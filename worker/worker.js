/**
 * ============================================================================
 * PlantaScan — Proxy seguro para la API de Grok (xAI)
 * Cloudflare Worker · JavaScript puro, sin dependencias
 * ============================================================================
 *
 * ¿Qué hace?
 *   Recibe la foto del frontend (POST /api/analyze, campo "image"), la envía a
 *   la API de Grok pidiendo un diagnóstico en JSON y devuelve ese JSON con la
 *   misma estructura que espera la app (status, species, checks, recommendations).
 *
 * ¿Dónde va la API key?
 *   NUNCA en este archivo ni en el repo. Se guarda como SECRETO cifrado en
 *   Cloudflare con:   npx wrangler secret put GROK_API_KEY
 *
 * Variables de entorno del Worker:
 *   GROK_API_KEY  (secreto, obligatoria) → tu key de la consola de xAI
 *   GROK_MODEL    (opcional)             → modelo con visión; si no se define
 *                                          se usa DEFAULT_MODEL
 *
 * Despliegue (desde la carpeta worker/):
 *   npx wrangler login
 *   npx wrangler secret put GROK_API_KEY      ← pega aquí la key NUEVA
 *   npx wrangler deploy
 *
 * Endpoints:
 *   GET  /            → health check
 *   POST /api/analyze → analiza una imagen (multipart/form-data, campo "image")
 * ============================================================================
 */

// Modelo de Grok con soporte de visión. Si tu cuenta usa otro, cámbialo aquí
// o define la variable GROK_MODEL en Cloudflare (recomendado: consulta
// https://api.x.ai/v1/models con tu key para ver los disponibles).
const DEFAULT_MODEL = "grok-4-fast-non-reasoning";

const XAI_URL = "https://api.x.ai/v1/chat/completions";

const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB

// Orígenes permitidos (el sitio de GitHub Pages y pruebas locales)
const ALLOWED_ORIGINS = ["https://misaglight04-ux.github.io"];

// Límite básico anti-abuso por IP (en memoria; se reinicia por instancia)
const RATE_LIMIT_MAX = 12;                    // peticiones...
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;  // ...cada 10 minutos
const rateBuckets = new Map();

/* ---------------------------------------------------------------------------
   Prompt para el modelo
--------------------------------------------------------------------------- */
const SYSTEM_PROMPT = `Eres un fitopatólogo botánico experto. Analizas fotos de plantas y respondes SIEMPRE con un objeto JSON válido, sin markdown ni texto adicional, con esta estructura exacta:

{
  "status": "healthy" | "attention" | "critical",
  "summary": "frase corta en español (máx. 140 caracteres) sobre el estado general",
  "species": { "name": "nombre científico probable", "commonName": "nombre común en español", "confidence": 0.0 },
  "checks": {
    "leaves":    { "state": "good" | "warn" | "bad", "text": "observación breve sobre las hojas" },
    "hydration": { "state": "good" | "warn" | "bad", "text": "observación breve sobre el riego/hidratación" },
    "light":     { "state": "good" | "warn" | "bad", "text": "observación breve sobre la luz" },
    "pests":     { "state": "good" | "warn" | "bad", "text": "observación breve sobre plagas o enfermedades" }
  },
  "recommendations": ["paso 1", "paso 2", "paso 3"]
}

Reglas:
- Responde todo en español.
- "healthy": sin problemas graves; "attention": señales leves o moderadas; "critical": daño importante o riesgo de muerte.
- En cada check: "good" = sin problema, "warn" = requiere atención, "bad" = problema serio.
- "confidence" es un número entre 0 y 1 según tu certeza sobre la especie.
- "recommendations": entre 3 y 5 pasos concretos y accionables.
- Si la foto no muestra claramente una planta o está borrosa, usa status "attention", dilo en summary y aun así devuelve el JSON completo.
- No inventes certezas ni datos que no puedas ver en la imagen.
- Devuelve SOLO el objeto JSON: sin \`\`\`json, sin explicaciones.`;

const USER_PROMPT = "Analiza la planta de esta imagen y devuelve únicamente el objeto JSON indicado.";

/* ---------------------------------------------------------------------------
   Handler principal del Worker
--------------------------------------------------------------------------- */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";

    // Preflight CORS
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    // Health check
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({ ok: true, service: "plantascan-proxy" }, 200, corsHeaders(origin));
    }

    if (url.pathname !== "/api/analyze") {
      return json({ error: "Ruta no encontrada." }, 404, corsHeaders(origin));
    }

    if (request.method !== "POST") {
      return json({ error: "Método no permitido. Usa POST." }, 405, corsHeaders(origin));
    }

    // Solo el sitio publicado (o localhost) puede llamar al proxy desde un navegador
    if (!isAllowedOrigin(origin)) {
      return json({ error: "Origen no permitido." }, 403, corsHeaders(origin));
    }

    // Límite básico de peticiones por IP
    const ip = request.headers.get("CF-Connecting-IP") || "desconocida";
    if (isRateLimited(ip)) {
      return json(
        { error: "Demasiadas peticiones. Espera unos minutos e inténtalo de nuevo." },
        429,
        corsHeaders(origin)
      );
    }

    // La key debe estar configurada como secreto del Worker
    if (!env.GROK_API_KEY) {
      return json(
        { error: "El proxy no tiene configurada la clave GROK_API_KEY." },
        500,
        corsHeaders(origin)
      );
    }

    try {
      // 1) Leer la imagen enviada por el frontend
      const formData = await request.formData();
      const image = formData.get("image");

      if (!image || typeof image === "string") {
        return json({ error: "Falta el campo 'image' con la foto." }, 400, corsHeaders(origin));
      }
      if (!image.type || !image.type.startsWith("image/")) {
        return json({ error: "El archivo debe ser una imagen." }, 400, corsHeaders(origin));
      }
      if (image.size > MAX_IMAGE_BYTES) {
        return json({ error: "La imagen es demasiado grande (máximo 15 MB)." }, 413, corsHeaders(origin));
      }

      // 2) Convertir la imagen a data URL base64 (formato que acepta la API)
      const buffer = await image.arrayBuffer();
      const dataUrl = `data:${image.type};base64,${arrayBufferToBase64(buffer)}`;

      // 3) Llamar a la API de Grok (xAI)
      const model = env.GROK_MODEL || DEFAULT_MODEL;
      const aiResponse = await fetch(XAI_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.GROK_API_KEY}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            {
              role: "user",
              content: [
                { type: "text", text: USER_PROMPT },
                { type: "image_url", image_url: { url: dataUrl } },
              ],
            },
          ],
        }),
      });

      if (!aiResponse.ok) {
        const errText = await aiResponse.text();
        console.error("Error de xAI:", aiResponse.status, errText.slice(0, 500));

        let message = "La API de Grok no pudo procesar la imagen. Inténtalo de nuevo.";
        if (aiResponse.status === 401 || aiResponse.status === 403) {
          message = "La API key de Grok es inválida o no tiene permisos.";
        } else if (aiResponse.status === 429) {
          message = "Se alcanzó el límite de uso de la API de Grok. Intenta más tarde.";
        } else if (aiResponse.status === 400 || aiResponse.status === 413) {
          message = "La API de Grok rechazó la imagen (prueba con una foto más ligera).";
        }
        return json({ error: message }, 502, corsHeaders(origin));
      }

      // 4) Extraer y validar el JSON que devolvió el modelo
      const aiData = await aiResponse.json();
      const content = extractText(aiData);
      const parsed = extractJson(content);

      if (!parsed) {
        console.error("Respuesta no válida del modelo:", String(content).slice(0, 500));
        return json(
          { error: "La IA devolvió una respuesta con formato no válido. Inténtalo de nuevo." },
          502,
          corsHeaders(origin)
        );
      }

      // 5) Normalizar y devolver el diagnóstico con la misma forma que el mock
      return json(normalizeResult(parsed), 200, corsHeaders(origin));
    } catch (error) {
      console.error("Error interno del proxy:", error);
      return json({ error: "Error interno del proxy. Inténtalo de nuevo." }, 500, corsHeaders(origin));
    }
  },
};

/* ---------------------------------------------------------------------------
   Utilidades
--------------------------------------------------------------------------- */

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  // Permitir pruebas locales (ej. npx serve / Live Server)
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

function corsHeaders(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (isAllowedOrigin(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function isRateLimited(ip) {
  const now = Date.now();
  const recent = (rateBuckets.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);

  if (recent.length >= RATE_LIMIT_MAX) {
    rateBuckets.set(ip, recent);
    return true;
  }

  recent.push(now);
  rateBuckets.set(ip, recent);

  // Poda sencilla para no crecer sin control
  if (rateBuckets.size > 5000) {
    for (const key of rateBuckets.keys()) {
      if (key !== ip) {
        rateBuckets.delete(key);
        break;
      }
    }
  }
  return false;
}

/** Convierte un ArrayBuffer en base64 (por bloques para no desbordar la pila) */
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/** Extrae el texto del mensaje del modelo (soporta string o array de partes) */
function extractText(aiData) {
  const content = aiData && aiData.choices && aiData.choices[0] && aiData.choices[0].message
    ? aiData.choices[0].message.content
    : "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part && part.text ? part.text : ""))
      .join("");
  }
  return "";
}

/** Intenta parsear el JSON aunque venga envuelto en ```json ... ``` o texto */
function extractJson(text) {
  if (typeof text !== "string") return null;

  let cleaned = text.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");

  try {
    return JSON.parse(cleaned);
  } catch (err) {
    // Intenta localizar el primer objeto {...}
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(cleaned.slice(start, end + 1));
    } catch (err2) {
      return null;
    }
  }
}

/** Asegura que la respuesta de la IA cumpla la estructura esperada por la app */
function normalizeResult(raw) {
  const statuses = ["healthy", "attention", "critical"];
  const statusLabels = { healthy: "Saludable", attention: "Atención", critical: "Crítico" };
  const states = ["good", "warn", "bad"];

  const status = statuses.includes(raw.status) ? raw.status : "attention";
  const species = raw.species || {};
  const rawChecks = raw.checks || {};

  const cleanCheck = (check) => ({
    state: states.includes(check && check.state) ? check.state : "good",
    text: String((check && check.text) || "Sin observaciones.").slice(0, 400),
  });

  let recommendations = Array.isArray(raw.recommendations)
    ? raw.recommendations
        .filter((item) => typeof item === "string" && item.trim())
        .slice(0, 6)
        .map((item) => item.trim().slice(0, 300))
    : [];
  if (!recommendations.length) {
    recommendations = [
      "Observa la planta durante los próximos días y ajusta el riego según la humedad de la tierra.",
    ];
  }

  const confidence = Number(species.confidence);

  return {
    id: `scan_${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`,
    analyzedAt: new Date().toISOString(),
    isMock: false,
    status,
    statusLabel: statusLabels[status],
    summary: String(raw.summary || "Diagnóstico generado por IA.").slice(0, 300),
    species: {
      name: String(species.name || "Especie sin identificar").slice(0, 80),
      commonName: String(species.commonName || "").slice(0, 80),
      confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
    },
    checks: {
      leaves: cleanCheck(rawChecks.leaves),
      hydration: cleanCheck(rawChecks.hydration),
      light: cleanCheck(rawChecks.light),
      pests: cleanCheck(rawChecks.pests),
    },
    recommendations,
  };
}
