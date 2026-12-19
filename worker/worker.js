/**
 * ============================================================================
 * PlantaScan — Proxy seguro para la API de DeepSeek (con visión)
 * Cloudflare Worker · JavaScript puro, sin dependencias
 * ============================================================================
 *
 * ¿Qué hace?
 *   Recibe la foto del frontend (POST /api/analyze, campo "image"), la envía a
 *   DeepSeek (modelo "deepseek-flash", con visión nativa) pidiendo un
 *   diagnóstico en JSON, y devuelve ese JSON con la misma estructura que
 *   espera la app (status, species, checks, recommendations).
 *
 * ¿Dónde va la API key?
 *   NUNCA en este archivo ni en el repo. Se guarda como SECRETO cifrado en
 *   Cloudflare con:   npx wrangler secret put DEEPSEEK_API_KEY
 *
 * Variables de entorno del Worker:
 *   DEEPSEEK_API_KEY  (secreto, obligatoria) → key de platform.deepseek.com
 *   DEEPSEEK_MODEL    (opcional)             → por defecto DEFAULT_MODEL
 *
 * Despliegue (desde la carpeta worker/):
 *   npx wrangler login
 *   npx wrangler secret put DEEPSEEK_API_KEY   ← pega aquí tu key
 *   npx wrangler deploy
 *
 * Ahorro de tokens (por eso es barato):
 *   - DeepSeek reescala cada imagen a ~1300×1300 px totales y la limita a
 *     ~1024 tokens de entrada, así que enviar fotos grandes no cuesta más.
 *   - El prompt es corto (~150 tokens) y se pide un JSON breve.
 *   - max_tokens = 800 limita la salida.
 *   - El frontend ya redimensiona la foto a máx. 1024 px antes de subirla.
 *
 * Endpoints:
 *   GET  /            → health check
 *   POST /api/analyze → analiza una imagen (multipart/form-data, campo "image")
 * ============================================================================
 */

// Modelo de DeepSeek con visión (docs: api-docs.deepseek.com/guides/vision)
const DEFAULT_MODEL = "deepseek-flash";

const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";

const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB (DeepSeek acepta hasta 32 MiB)
const MAX_OUTPUT_TOKENS = 800;             // tope de tokens de salida (ahorro)

// Orígenes permitidos (el sitio de GitHub Pages y pruebas locales)
const ALLOWED_ORIGINS = ["https://misaglight04-ux.github.io"];

// Límite básico anti-abuso por IP (en memoria; se reinicia por instancia)
const RATE_LIMIT_MAX = 12;                    // peticiones...
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;  // ...cada 10 minutos
const rateBuckets = new Map();

/* ---------------------------------------------------------------------------
   Prompt compacto (pocos tokens) para el modelo
--------------------------------------------------------------------------- */
const SYSTEM_PROMPT = `Eres fitopatólogo experto. Analiza la foto de la planta y responde SOLO con este JSON válido (en español, sin markdown):
{"status":"healthy|attention|critical","summary":"máx 120 caracteres","species":{"name":"nombre científico","commonName":"nombre común","confidence":0.0},"checks":{"leaves":{"state":"good|warn|bad","text":"máx 90 caracteres"},"hydration":{"state":"good|warn|bad","text":"máx 90 caracteres"},"light":{"state":"good|warn|bad","text":"máx 90 caracteres"},"pests":{"state":"good|warn|bad","text":"máx 90 caracteres"}},"recommendations":["3 pasos concretos, máx 100 caracteres cada uno"]}
Reglas: healthy=sin problemas; attention=señales leves o moderadas; critical=daño grave. good=sin problema; warn=revisar; bad=problema serio. confidence entre 0 y 1. Si la foto no muestra bien la planta, usa status "attention" y dilo en summary. Responde solo el JSON.`;

const USER_PROMPT = "Analiza esta planta.";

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
      return json({ ok: true, service: "plantascan-proxy", provider: "deepseek" }, 200, corsHeaders(origin));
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
    if (!env.DEEPSEEK_API_KEY) {
      return json(
        { error: "El proxy no tiene configurada la clave DEEPSEEK_API_KEY." },
        500,
        corsHeaders(origin)
      );
    }

    const model = env.DEEPSEEK_MODEL || DEFAULT_MODEL;

    try {
      // 1) Leer la imagen enviada por el frontend
      let formData;
      try {
        formData = await request.formData();
      } catch (err) {
        return json({ error: "La petición debe ser multipart/form-data con el campo 'image'." }, 400, corsHeaders(origin));
      }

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

      // 2) Convertir la imagen a data URL base64 (formato que acepta DeepSeek)
      const buffer = await image.arrayBuffer();
      const dataUrl = `data:${image.type};base64,${arrayBufferToBase64(buffer)}`;

      // 3) Llamar a la API de DeepSeek (Chat Completions, compatible OpenAI)
      const aiResponse = await fetch(DEEPSEEK_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.DEEPSEEK_API_KEY}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          max_tokens: MAX_OUTPUT_TOKENS,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            {
              role: "user",
              content: [
                { type: "text", text: USER_PROMPT },
                { type: "image_url", image_url: { url: dataUrl, detail: "high" } },
              ],
            },
          ],
        }),
      });

      if (!aiResponse.ok) {
        const errText = await aiResponse.text();
        console.error("Error de DeepSeek:", aiResponse.status, errText.slice(0, 600));

        const detail = extractApiError(errText).slice(0, 220);
        let message;

        if (aiResponse.status === 401 || aiResponse.status === 403) {
          message = "La API key de DeepSeek es inválida o no tiene permisos.";
        } else if (aiResponse.status === 402) {
          message = "Tu cuenta de DeepSeek no tiene saldo suficiente. Recarga en platform.deepseek.com.";
        } else if (aiResponse.status === 429) {
          message = "Se alcanzó el límite de uso de DeepSeek. Intenta más tarde.";
        } else if (aiResponse.status === 404) {
          message = `El modelo "${model}" no está disponible en tu cuenta. Cambia DEEPSEEK_MODEL en el Worker.`;
        } else if ([400, 413, 415, 422].includes(aiResponse.status)) {
          message = `DeepSeek rechazó la solicitud${detail ? `: ${detail}` : " (revisa el modelo configurado o la imagen)"}.`;
        } else {
          message = detail
            ? `Error de la API de DeepSeek: ${detail}`
            : "La API de DeepSeek no pudo procesar la imagen. Inténtalo de nuevo.";
        }
        return json({ error: message }, 502, corsHeaders(origin));
      }

      // 4) Extraer y validar el JSON que devolvió el modelo
      const aiData = await aiResponse.json();
      const content = extractResponseText(aiData);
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

/**
 * Extrae el texto de la respuesta del modelo.
 * Soporta Chat Completions (choices[0].message.content), que es lo que usa
 * DeepSeek, y también el formato Responses API por si se cambia de proveedor.
 */
function extractResponseText(aiData) {
  if (!aiData || typeof aiData !== "object") return "";

  // Chat Completions
  const message = aiData.choices && aiData.choices[0] && aiData.choices[0].message;
  const legacy = message ? message.content : "";
  if (typeof legacy === "string" && legacy.trim()) return legacy;
  if (Array.isArray(legacy)) {
    const joined = legacy.map((part) => (typeof part === "string" ? part : (part && part.text) || "")).join("");
    if (joined.trim()) return joined;
  }

  // Responses API (por compatibilidad)
  if (typeof aiData.output_text === "string" && aiData.output_text.trim()) {
    return aiData.output_text;
  }
  if (Array.isArray(aiData.output)) {
    const parts = [];
    for (const item of aiData.output) {
      if (!item || !Array.isArray(item.content)) continue;
      for (const part of item.content) {
        if (typeof part === "string") parts.push(part);
        else if (part && typeof part.text === "string") parts.push(part.text);
      }
    }
    if (parts.length) return parts.join("");
  }
  return "";
}

/** Saca el mensaje de error legible de una respuesta de error de la API */
function extractApiError(errText) {
  try {
    const data = JSON.parse(errText);
    if (typeof data.error === "string") return data.error;
    if (data.error && typeof data.error.message === "string") return data.error.message;
    if (typeof data.message === "string") return data.message;
    if (typeof data.detail === "string") return data.detail;
  } catch (err) {
    // No era JSON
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
        .slice(0, 5)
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
