/* ==========================================================================
   PlantaScan — script.js (MVP)
   JavaScript puro, sin librerías ni frameworks.

   Piezas principales:
     1. analyzePlant(imageFile)  → módulo de análisis. HOY devuelve un mock
        realista en JSON. Ahí mismo está marcado dónde conectar /api/analyze.
     2. Flujo de interfaz: selección/captura de imagen, vista previa,
        animación de escaneo y render de la tarjeta de resultados.
     3. Historial local con localStorage (últimos escaneos guardados).
   ========================================================================== */

"use strict";

/* ==========================================================================
   1. CONFIGURACIÓN
   ========================================================================== */

const HISTORY_KEY = "plantascan_history_v1"; // clave de localStorage
const HISTORY_LIMIT = 8;                     // máx. de escaneos guardados
const MAX_FILE_MB = 15;                      // tamaño máximo de imagen aceptado

// Frases que rotan sobre la imagen mientras "analiza"
const SCAN_STEPS = [
  "Detectando especie…",
  "Evaluando hojas…",
  "Revisando hidratación…",
  "Buscando plagas…",
];

/* Proxy seguro para el análisis real con IA (DeepSeek):
   - endpoint: ""  → usa el diagnóstico simulado (mock).
   - Cuando despliegues el Cloudflare Worker de la carpeta worker/, pega aquí
     su URL, por ejemplo: "https://plantascan-proxy.TU-SUBDOMINIO.workers.dev/api/analyze"
   - NUNCA escribas aquí una API key: este archivo es público. La key vive
     como secreto cifrado (variable de entorno) dentro del Worker. */
const API_CONFIG = {
  endpoint: "https://plantascan-proxy.plantaescaner.workers.dev/api/analyze",
};

/* ==========================================================================
   2. MÓDULO DE ANÁLISIS: analyzePlant(imageFile)
   ========================================================================== */

/**
 * Analiza una foto de una planta y devuelve un diagnóstico.
 *
 * @param {File} imageFile - Archivo de imagen seleccionado por el usuario.
 * @returns {Promise<Object>} Diagnóstico con esta estructura:
 *   {
 *     id: string,
 *     analyzedAt: string (ISO),
 *     isMock: boolean,
 *     status: "healthy" | "attention" | "critical",
 *     statusLabel: string,
 *     summary: string,
 *     species: { name, commonName, confidence },
 *     checks: {
 *       leaves:    { state: "good"|"warn"|"bad", text: string },
 *       hydration: { state, text },
 *       light:     { state, text },
 *       pests:     { state, text }
 *     },
 *     recommendations: string[]
 *   }
 *
 * ────────────────────────────────────────────────────────────────────────────
 * 🔌 ARQUITECTURA SEGURA (frontend → proxy → DeepSeek)
 * ────────────────────────────────────────────────────────────────────────────
 * Este archivo es público (GitHub Pages), así que NUNCA debe contener una
 * API key. El flujo con IA real es:
 *
 *   Navegador ──POST "image"──▶ Cloudflare Worker (worker/worker.js)
 *                                     │  guarda DEEPSEEK_API_KEY como SECRETO
 *                                     ▼
 *                              API de DeepSeek (deepseek-flash con visión)
 *
 * 1) Despliega el Worker de la carpeta worker/ y configura el secreto
 *    DEEPSEEK_API_KEY en Cloudflare (instrucciones en worker/worker.js).
 * 2) Pega la URL del Worker en API_CONFIG.endpoint (al inicio del archivo).
 * 3) Mientras endpoint esté vacío, la app usa el diagnóstico simulado (mock).
 *
 * El Worker devuelve exactamente la misma estructura JSON que el mock.
 * ────────────────────────────────────────────────────────────────────────────
 */
async function analyzePlant(imageFile) {
  const endpoint = (API_CONFIG.endpoint || "").trim();

  // ── Modo demo: sin proxy configurado → diagnóstico simulado ──────────────
  if (!endpoint) {
    await wait(2800); // latencia simulada para mostrar la animación de escaneo
    return buildMockDiagnosis(imageFile);
  }

  // ── Modo real: envía la foto al proxy (/api/analyze) ─────────────────────
  // Antes de subirla, se redimensiona/comprime en el navegador (máx. 1024 px
  // y JPEG ~82 %): así las fotos de celular pesan poco y siempre van en un
  // formato que DeepSeek acepta (JPEG/PNG/WebP).
  const uploadFile = await prepareImageForUpload(imageFile);

  const formData = new FormData();
  formData.append("image", uploadFile, uploadFile.name || "planta.jpg");

  // Espera mínima para que la animación de escaneo no parpadee
  const [response] = await Promise.all([
    fetch(endpoint, { method: "POST", body: formData }),
    wait(1800),
  ]);

  if (!response.ok) {
    let detail = "";
    try {
      const errorBody = await response.json();
      if (errorBody && errorBody.error) detail = `: ${errorBody.error}`;
    } catch (err) {
      // La respuesta de error no era JSON; se ignora
    }
    throw new Error(`Error del proxy (${response.status})${detail}`);
  }

  const result = await response.json();
  result.isMock = false;
  return result;
}

/* --------------------------------------------------------------------------
   Datos del mock: 5 diagnósticos realistas de ejemplo.
   Se elige uno de forma determinista según el archivo (mismo archivo →
   mismo resultado), para que la demo se sienta coherente.
-------------------------------------------------------------------------- */

const STATUS_META = {
  healthy: { label: "Saludable" },
  attention: { label: "Atención" },
  critical: { label: "Crítico" },
};

const DIAGNOSIS_TEMPLATES = [
  // 0 — Saludable: Monstera
  {
    status: "healthy",
    summary: "Tu planta se ve sana y bien cuidada. Mantén la rutina actual.",
    species: { name: "Monstera deliciosa", commonName: "Costilla de Adán", confidence: 0.91 },
    checks: {
      leaves: { state: "good", text: "Hojas verdes, firmes y sin manchas. Buen tamaño y color uniforme." },
      hydration: { state: "good", text: "El sustrato se ve ligeramente húmedo; el riego es adecuado." },
      light: { state: "good", text: "Luz indirecta brillante, ideal para esta especie." },
      pests: { state: "good", text: "No se detectan signos de plagas ni hongos." },
    },
    recommendations: [
      "Riega solo cuando los primeros 2–3 cm de tierra estén secos al tacto.",
      "Colócala cerca de una ventana con luz indirecta; evita el sol fuerte del mediodía.",
      "Limpia el polvo de las hojas con un paño húmedo una vez por semana.",
      "Rota la maceta cada 7–10 días para que crezca pareja.",
      "Trasplántala a una maceta un poco más grande cada 1–2 años.",
    ],
  },

  // 1 — Saludable: Aloe vera
  {
    status: "healthy",
    summary: "La planta muestra un estado excelente, con hojas firmes y buen color.",
    species: { name: "Aloe vera", commonName: "Sábila", confidence: 0.88 },
    checks: {
      leaves: { state: "good", text: "Hojas carnosas, firmes y de color verde uniforme." },
      hydration: { state: "good", text: "Hidratación correcta; el exceso de agua es el principal riesgo." },
      light: { state: "good", text: "Buena exposición a la luz; tolera el sol suave de la mañana." },
      pests: { state: "good", text: "Sin indicios de plagas ni podredumbre en la base." },
    },
    recommendations: [
      "Riega de forma abundante pero espaciada: deja secar la tierra entre riegos.",
      "Ubícala en un lugar muy luminoso, con algo de sol directo suave.",
      "Usa una maceta con buen drenaje y sustrato para cactus o suculentas.",
      "Retira las hojas exteriores que se sequen y revisa la base una vez al mes.",
    ],
  },

  // 2 — Atención: Pothos con poca luz
  {
    status: "attention",
    summary: "La planta está viva, pero muestra señales leves de estrés que conviene corregir pronto.",
    species: { name: "Epipremnum aureum", commonName: "Pothos o potus", confidence: 0.84 },
    checks: {
      leaves: { state: "warn", text: "Algunas hojas inferiores están pálidas y una perdió intensidad de color." },
      hydration: { state: "good", text: "La humedad del sustrato parece correcta." },
      light: { state: "warn", text: "Los tallos crecen inclinados hacia la luz: está en un lugar demasiado sombreado." },
      pests: { state: "good", text: "No se observan plagas a simple vista." },
    },
    recommendations: [
      "Acércala a una ventana con luz indirecta abundante o dale luz artificial 6–8 h al día.",
      "Gira la maceta cada 7 días para que crezca de forma equilibrada.",
      "Poda las hojas más pálidas o amarillas para estimular brotes nuevos.",
      "Mantén el riego actual: riega cuando la capa superior de tierra esté seca.",
      "Revisa la parte inferior de las hojas una vez por semana como prevención.",
    ],
  },

  // 3 — Atención: Calathea con exceso de riego
  {
    status: "attention",
    summary: "Detectamos primeros signos de exceso de agua. Ajustar el riego ahora evitará problemas mayores.",
    species: { name: "Calathea orbifolia", commonName: "Calatea", confidence: 0.79 },
    checks: {
      leaves: { state: "warn", text: "Bordes ligeramente ondulados y algunas puntas marrones en hojas viejas." },
      hydration: { state: "warn", text: "Sustrato visiblemente demasiado húmedo; posible encharcamiento." },
      light: { state: "good", text: "Luz suave e indirecta, adecuada para esta especie." },
      pests: { state: "warn", text: "Manchas tenues compatibles con hongos por demasiada humedad." },
    },
    recommendations: [
      "Suspende el riego entre 7 y 10 días y comprueba que la maceta drene bien.",
      "Si hay agua estancada en el plato, vacíalo y usa una maceta con agujeros.",
      "Retira con tijeras limpias las hojas con puntas muy secas.",
      "Ventila la zona y evita mojar las hojas al regar.",
      "Cuando retomes el riego, hazlo solo cuando la tierra esté casi seca.",
    ],
  },

  // 4 — Crítico: Dracaena con plagas y deshidratación
  {
    status: "critical",
    summary: "Se detectan problemas importantes: varias hojas dañadas y posibles plagas. Actúa esta semana para recuperarla.",
    species: { name: "Dracaena marginata", commonName: "Dracaena", confidence: 0.73 },
    checks: {
      leaves: { state: "bad", text: "Varias hojas amarillas, puntas secas y pérdida notable de follaje." },
      hydration: { state: "warn", text: "Tierra muy seca y algunos brotes marchitos." },
      light: { state: "good", text: "Cantidad de luz aceptable, aunque mejoraría en un lugar más claro." },
      pests: { state: "bad", text: "Pequeños puntos y telarañas finas compatibles con ácaros o cochinilla." },
    },
    recommendations: [
      "Aísla la planta de las demás para evitar que las plagas se propaguen.",
      "Limpia las hojas por ambos lados con agua templada y jabón potásico.",
      "Riega a fondo y retira las hojas muy dañadas con tijeras limpias.",
      "Revisa el envés de las hojas cada 5 días durante dos semanas.",
      "Si las plagas siguen, aplica aceite de neem siguiendo las instrucciones del producto.",
    ],
  },
];

/* Genera un hash simple y estable a partir de un texto */
function hashString(text) {
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = (hash * 31 + text.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

/* Construye el diagnóstico simulado con la misma forma que tendría la API real */
function buildMockDiagnosis(imageFile) {
  const seed = hashString(`${imageFile.name}|${imageFile.size}|${imageFile.lastModified}`);
  const template = DIAGNOSIS_TEMPLATES[seed % DIAGNOSIS_TEMPLATES.length];

  return {
    id: `scan_${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`,
    analyzedAt: new Date().toISOString(),
    isMock: true,
    status: template.status,
    statusLabel: STATUS_META[template.status].label,
    summary: template.summary,
    species: { ...template.species },
    checks: JSON.parse(JSON.stringify(template.checks)),
    recommendations: [...template.recommendations],
  };
}

/* ==========================================================================
   3. REFERENCIAS DEL DOM Y ESTADO
   ========================================================================== */

const els = {
  // Escáner
  scanner: document.getElementById("scanner"),
  dropzone: document.getElementById("dropzone"),
  galleryBtn: document.getElementById("gallery-btn"),
  cameraInput: document.getElementById("camera-input"),
  galleryInput: document.getElementById("gallery-input"),
  scanError: document.getElementById("scan-error"),
  preview: document.getElementById("preview"),
  previewFrame: document.getElementById("preview-frame"),
  previewImg: document.getElementById("preview-img"),
  scanLabel: document.getElementById("scan-label"),
  fileChip: document.getElementById("file-chip"),
  analyzeBtn: document.getElementById("analyze-btn"),
  analyzeBtnLabel: document.getElementById("analyze-btn-label"),
  changeBtn: document.getElementById("change-btn"),
  // Resultado
  result: document.getElementById("result"),
  resultPlaceholder: document.getElementById("result-placeholder"),
  resultContent: document.getElementById("result-content"),
  // Historial
  historyList: document.getElementById("history-list"),
  historyEmpty: document.getElementById("history-empty"),
  clearHistoryBtn: document.getElementById("clear-history-btn"),
  // Otros
  toast: document.getElementById("toast"),
};

let currentFile = null;       // File seleccionado listo para analizar
let previewUrl = null;        // Object URL de la vista previa (hay que liberarla)
let currentResult = null;     // Diagnóstico que se está mostrando
let currentEntryId = null;    // id del historial correspondiente al resultado visible
let isScanning = false;       // evita dobles análisis simultáneos
let scanStepTimer = null;     // intervalo que rota las frases del escáner
let toastTimer = null;

let historyItems = loadHistory(); // últimos escaneos guardados en localStorage

/* ==========================================================================
   4. UTILIDADES
   ========================================================================== */

/* Espera N milisegundos (para simular latencia en el mock) */
function wait(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/* Escapa texto para insertarlo con seguridad como HTML */
function escapeHTML(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/* Tamaño de archivo legible: "1.8 MB", "340 KB"... */
function formatBytes(bytes) {
  if (typeof bytes !== "number") return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/* Nombre de archivo corto conservando la extensión */
function truncateFileName(name, max = 28) {
  if (name.length <= max) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot) : "";
  return `${name.slice(0, Math.max(4, max - ext.length - 1))}…${ext}`;
}

/* Fecha corta en español: "19 dic, 07:45" */
function formatDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("es-EC", {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  } catch (err) {
    return date.toLocaleString();
  }
}

/* Aviso flotante inferior */
function showToast(message) {
  if (!els.toast) return;
  els.toast.textContent = message;
  els.toast.classList.add("is-visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => els.toast.classList.remove("is-visible"), 2600);
}

/* Mensaje de error bajo la zona de carga */
function showError(message) {
  els.scanError.textContent = message;
  els.scanError.hidden = false;
}
function hideError() {
  els.scanError.hidden = true;
  els.scanError.textContent = "";
}

/* Crea una miniatura JPEG pequeña para guardarla en localStorage
   (guardar la foto original llenaría la cuota del navegador). */
function createThumbnail(file, maxSize = 180) {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);

    img.onload = () => {
      try {
        const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.72));
      } catch (err) {
        resolve("");
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve("");
    };
    img.src = url;
  });
}

/* Prepara la imagen para subirla al proxy: si es muy grande o no está en
   JPEG/PNG/WebP, la redibuja en un canvas y la convierte a JPEG ligero.
   Si algo falla, devuelve el archivo original tal cual. */
const MAX_UPLOAD_SIDE = 1024;   // lado máximo en píxeles
const UPLOAD_QUALITY = 0.82;    // calidad JPEG (0–1)

function prepareImageForUpload(file) {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);

    img.onload = () => {
      try {
        const maxSide = Math.max(img.width, img.height);
        const needsResize = maxSide > MAX_UPLOAD_SIDE;
        const supportedType = ["image/jpeg", "image/png", "image/webp"].includes(file.type);
        const alreadyLight = file.size <= 1.5 * 1024 * 1024 && supportedType;

        if (!needsResize && alreadyLight) {
          URL.revokeObjectURL(url);
          resolve(file); // ya es ligera y de un formato aceptado
          return;
        }

        const scale = Math.min(1, MAX_UPLOAD_SIDE / maxSide);
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));

        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#ffffff"; // fondo blanco si la foto tiene transparencia
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

        canvas.toBlob(
          (blob) => {
            URL.revokeObjectURL(url);
            resolve(blob || file);
          },
          "image/jpeg",
          UPLOAD_QUALITY
        );
      } catch (err) {
        URL.revokeObjectURL(url);
        resolve(file);
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(file);
    };

    img.src = url;
  });
}

/* ==========================================================================
   5. SELECCIÓN DE IMAGEN
   ========================================================================== */

/* Valida el archivo elegido y pasa al estado de vista previa */
function handleFile(file) {
  if (!file || isScanning) return;
  hideError();

  if (!file.type || !file.type.startsWith("image/")) {
    showError("El archivo debe ser una imagen (JPG, PNG o WEBP).");
    return;
  }
  if (file.size > MAX_FILE_MB * 1024 * 1024) {
    showError(`La imagen es demasiado grande (máximo ${MAX_FILE_MB} MB).`);
    return;
  }

  // Libera la URL anterior si había una vista previa
  if (previewUrl) URL.revokeObjectURL(previewUrl);

  previewUrl = URL.createObjectURL(file);
  currentFile = file;

  els.previewImg.src = previewUrl;
  els.fileChip.textContent = `${truncateFileName(file.name)} · ${formatBytes(file.size)}`;
  els.previewFrame.classList.remove("is-scanning");

  // Muestra la vista previa y oculta la zona de carga
  els.dropzone.hidden = true;
  els.galleryBtn.hidden = true;
  els.preview.hidden = false;

  // El resultado anterior deja de ser válido para esta nueva foto
  resetResultPanel();
}

/* Vuelve al estado inicial de captura (sin foto seleccionada) */
function backToPicker() {
  if (isScanning) return;

  stopScanningUI();

  currentFile = null;
  if (previewUrl) {
    URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  }

  els.previewImg.removeAttribute("src");
  els.fileChip.textContent = "";
  els.preview.hidden = true;
  els.dropzone.hidden = false;
  els.galleryBtn.hidden = false;

  // Limpia los inputs para poder volver a elegir el mismo archivo
  els.cameraInput.value = "";
  els.galleryInput.value = "";

  hideError();
  resetResultPanel();
}

/* "Escanear otra planta": limpia todo y vuelve arriba del escáner */
function resetScanner() {
  backToPicker();
  els.scanner.scrollIntoView({ behavior: "smooth", block: "start" });
  els.dropzone.focus({ preventScroll: true });
}

/* Deja el panel de resultado en su estado de placeholder */
function resetResultPanel() {
  currentResult = null;
  currentEntryId = null;
  els.resultPlaceholder.hidden = false;
  els.resultContent.hidden = true;
  els.resultContent.innerHTML = "";
}

/* ==========================================================================
   6. FLUJO DE ANÁLISIS Y RESULTADOS
   ========================================================================== */

function startScanningUI() {
  isScanning = true;

  els.previewFrame.classList.add("is-scanning");
  els.previewFrame.setAttribute("aria-busy", "true");

  els.analyzeBtn.disabled = true;
  els.analyzeBtn.classList.add("is-loading");
  els.analyzeBtnLabel.textContent = "Analizando…";
  els.changeBtn.disabled = true;

  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  window.clearInterval(scanStepTimer);
  if (reduceMotion) {
    els.scanLabel.textContent = "Analizando imagen…";
    return;
  }

  let step = 0;
  els.scanLabel.textContent = SCAN_STEPS[step];
  scanStepTimer = window.setInterval(() => {
    step = (step + 1) % SCAN_STEPS.length;
    els.scanLabel.textContent = SCAN_STEPS[step];
  }, 700);
}

function stopScanningUI() {
  isScanning = false;
  window.clearInterval(scanStepTimer);
  scanStepTimer = null;

  els.previewFrame.classList.remove("is-scanning");
  els.previewFrame.removeAttribute("aria-busy");

  els.analyzeBtn.disabled = false;
  els.analyzeBtn.classList.remove("is-loading");
  els.analyzeBtnLabel.textContent = "Analizar planta";
  els.changeBtn.disabled = false;

  els.scanLabel.textContent = "Analizando imagen…";
}

/* Orquesta el análisis cuando el usuario pulsa "Analizar planta" */
async function handleAnalyze() {
  if (!currentFile || isScanning) return;

  hideError();
  startScanningUI();

  try {
    const result = await analyzePlant(currentFile);

    // Normaliza campos mínimos por si una API real devuelve datos incompletos
    result.id = result.id || `scan_${Date.now().toString(36)}`;
    result.analyzedAt = result.analyzedAt || new Date().toISOString();
    result.status = STATUS_META[result.status] ? result.status : "attention";
    result.statusLabel = result.statusLabel || STATUS_META[result.status].label;
    result.species = result.species || { name: "Especie sin identificar", confidence: 0 };

    stopScanningUI();
    showResult(result);

    const saved = await saveToHistory(result, currentFile);
    showToast(saved ? "Análisis guardado en el historial" : "No se pudo guardar en el historial");

    scrollToResultIfMobile();
  } catch (error) {
    console.error("Error al analizar la imagen:", error);
    stopScanningUI();

    // Si el proxy devolvió un mensaje claro, muéstralo; si no, mensaje genérico
    const proxyMessage =
      error && /^Error del proxy/.test(error.message)
        ? error.message.replace(/^Error del proxy \(\d+\):?\s*/, "")
        : "";
    showError(proxyMessage || "No se pudo analizar la imagen. Inténtalo de nuevo.");
    showToast("Error al analizar la imagen");
  }
}

/* Pinta un resultado (recién analizado o abierto desde el historial) */
function showResult(result) {
  currentResult = result;
  els.resultPlaceholder.hidden = true;
  els.resultContent.hidden = false;
  els.resultContent.innerHTML = renderResult(result);
}

/* En móvil, baja hasta la tarjeta de resultado; en escritorio ya es visible */
function scrollToResultIfMobile() {
  if (window.matchMedia("(max-width: 959px)").matches) {
    els.result.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

/* --------------------------------------------------------------------------
   Iconos y etiquetas usados al renderizar el resultado
-------------------------------------------------------------------------- */

const CHECK_META = [
  { key: "leaves", label: "Hojas", icon: "leaf" },
  { key: "hydration", label: "Hidratación", icon: "drop" },
  { key: "light", label: "Luz", icon: "sun" },
  { key: "pests", label: "Plagas", icon: "bug" },
];

const CHECK_STATES = ["good", "warn", "bad"];
const STATE_LABELS = { good: "Óptimo", warn: "Revisar", bad: "Problema" };

const CHECK_ICONS = {
  leaf:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 19c0-8 5-13 14-14 0 9-5 14-13 14Z"/><path d="M5 19c2.5-5.5 6-8.5 10-10.5"/></svg>',
  drop:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5c3.2 3.8 6 7.1 6 10.5a6 6 0 0 1-12 0c0-3.4 2.8-6.7 6-10.5Z"/></svg>',
  sun:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.2M12 19.3v2.2M4.6 4.6l1.6 1.6M17.8 17.8l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.6 19.4l1.6-1.6M17.8 6.2l1.6-1.6"/></svg>',
  bug:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="8" height="11" rx="4"/><path d="M9.5 8V6.5a2.5 2.5 0 0 1 5 0V8M4 12h4M16 12h4M4.5 17.5 8 16M19.5 17.5 16 16M4.5 6.5 8 8M19.5 6.5 16 8"/></svg>',
};

const ICON_CHEVRON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>';

/* Construye el HTML de la tarjeta de resultados a partir del JSON */
function renderResult(result) {
  const status = STATUS_META[result.status] ? result.status : "attention";
  const statusLabel = result.statusLabel || STATUS_META[status].label;
  const species = result.species || { name: "Especie sin identificar", confidence: 0 };
  const confidence = Math.round((species.confidence || 0) * 100);

  const disclaimer = result.isMock
    ? "// resultado de demostración (mock) · aún sin IA real conectada"
    : "// diagnóstico asistido por IA (DeepSeek) · puede equivocarse; ante dudas consulta a un especialista";

  // Diagnóstico: hojas, hidratación, luz y plagas
  const checksHTML = CHECK_META.map(({ key, label, icon }) => {
    const check = result.checks && result.checks[key];
    if (!check) return "";
    const state = CHECK_STATES.includes(check.state) ? check.state : "good";

    return `
      <li class="check check--${state}">
        <span class="check__icon" aria-hidden="true">${CHECK_ICONS[icon] || ""}</span>
        <div class="check__body">
          <div class="check__top">
            <span class="check__label">${escapeHTML(label)}</span>
            <span class="check__state">${STATE_LABELS[state]}</span>
          </div>
          <p class="check__text">${escapeHTML(check.text || "")}</p>
        </div>
      </li>`;
  }).join("");

  // Recomendaciones paso a paso
  const stepsHTML = (result.recommendations || [])
    .map(
      (recommendation, index) => `
        <li class="step">
          <span class="step__num" aria-hidden="true">${index + 1}</span>
          <p class="step__text">${escapeHTML(recommendation)}</p>
        </li>`
    )
    .join("");

  return `
    <div class="result__inner">
      <header class="result__head">
        <span class="status-badge status-badge--${status}">
          <span class="status-badge__dot" aria-hidden="true"></span>
          ${escapeHTML(statusLabel)}
        </span>
        <span class="result__date">${escapeHTML(formatDate(result.analyzedAt))}</span>
      </header>

      <p class="result__summary">${escapeHTML(result.summary || "")}</p>

      <div class="species">
        <span class="species__icon" aria-hidden="true">${CHECK_ICONS.leaf}</span>
        <div class="species__info">
          <label class="species__label" for="species-input">
            Posible especie · ${confidence}% de confianza
          </label>
          <span class="species__field">
            <input
              class="species__input"
              id="species-input"
              type="text"
              value="${escapeHTML(species.name || "Especie sin identificar")}"
              placeholder="Escribe el nombre de tu planta"
              autocomplete="off"
              maxlength="60"
              title="Puedes corregir el nombre si conoces tu planta"
            />
            <svg class="species__pencil" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3Z"/><path d="m13.5 7.5 3 3"/>
            </svg>
          </span>
        </div>
      </div>

      <h3 class="result__subtitle">Diagnóstico</h3>
      <ul class="checks">${checksHTML}</ul>

      <h3 class="result__subtitle">Plan de cuidados</h3>
      <ol class="steps">${stepsHTML}</ol>

      <p class="result__disclaimer">${escapeHTML(disclaimer)}</p>

      <div class="result__actions">
        <button class="btn btn--primary" type="button" data-action="rescan">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 9a2 2 0 0 1 2-2h2l1.4-2.5h7.2L17 7h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9Z"/>
            <circle cx="12" cy="13.2" r="3.6"/>
          </svg>
          Escanear otra planta
        </button>
      </div>
    </div>`;
}

/* ==========================================================================
   7. HISTORIAL LOCAL (localStorage)
   ========================================================================== */

function loadHistory() {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    // Descarta entradas corruptas o de versiones anteriores
    return parsed.filter((entry) => entry && entry.id && entry.result);
  } catch (error) {
    console.warn("No se pudo leer el historial:", error);
    return [];
  }
}

function saveHistory() {
  try {
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(historyItems));
    return true;
  } catch (error) {
    // P. ej. cuota llena o navegación privada restrictiva
    console.warn("No se pudo guardar el historial:", error);
    return false;
  }
}

/* Guarda un escaneo (con miniatura) al principio del historial */
async function saveToHistory(result, file) {
  const thumbnail = file ? await createThumbnail(file) : "";

  const entry = {
    id: result.id,
    createdAt: result.analyzedAt,
    thumbnail,
    result,
  };

  currentEntryId = entry.id;
  historyItems.unshift(entry);
  if (historyItems.length > HISTORY_LIMIT) historyItems.length = HISTORY_LIMIT;

  const saved = saveHistory();
  renderHistory();
  return saved;
}

/* Pinta la lista de historial reciente */
function renderHistory() {
  const hasItems = historyItems.length > 0;

  els.historyEmpty.hidden = hasItems;
  els.clearHistoryBtn.hidden = !hasItems;

  if (!hasItems) {
    els.historyList.innerHTML = "";
    return;
  }

  els.historyList.innerHTML = historyItems
    .map((entry) => {
      const result = entry.result;
      const status = STATUS_META[result.status] ? result.status : "attention";
      const statusLabel = result.statusLabel || STATUS_META[status].label;
      const speciesName = (result.species && result.species.name) || "Especie sin identificar";

      const thumbHTML = entry.thumbnail
        ? `<img class="history-item__thumb" src="${escapeHTML(entry.thumbnail)}" alt="" />`
        : `<span class="history-item__thumb history-item__thumb--empty" aria-hidden="true">${CHECK_ICONS.leaf}</span>`;

      return `
        <li>
          <button class="history-item" type="button" data-id="${escapeHTML(entry.id)}"
                  aria-label="Ver diagnóstico de ${escapeHTML(speciesName)}">
            ${thumbHTML}
            <span class="history-item__info">
              <span class="history-item__species">${escapeHTML(speciesName)}</span>
              <span class="history-item__meta">${escapeHTML(formatDate(entry.createdAt))}</span>
            </span>
            <span class="mini-badge mini-badge--${status}">${escapeHTML(statusLabel)}</span>
            <span class="history-item__chevron" aria-hidden="true">${ICON_CHEVRON}</span>
          </button>
        </li>`;
    })
    .join("");
}

/* ==========================================================================
   8. EVENTOS E INICIALIZACIÓN
   ========================================================================== */

/* --- Zona de carga: clic, teclado y arrastrar/soltar --- */
els.dropzone.addEventListener("click", () => els.cameraInput.click());

els.dropzone.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    els.cameraInput.click();
  }
});

["dragenter", "dragover"].forEach((type) => {
  els.dropzone.addEventListener(type, (event) => {
    event.preventDefault();
    els.dropzone.classList.add("is-dragover");
  });
});

els.dropzone.addEventListener("dragleave", (event) => {
  if (!els.dropzone.contains(event.relatedTarget)) {
    els.dropzone.classList.remove("is-dragover");
  }
});

els.dropzone.addEventListener("drop", (event) => {
  event.preventDefault();
  els.dropzone.classList.remove("is-dragover");
  const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
  if (file) handleFile(file);
});

// Evita que el navegador abra una imagen si se suelta fuera de la dropzone
["dragover", "drop"].forEach((type) => {
  window.addEventListener(type, (event) => event.preventDefault());
});

/* --- Botones e inputs de captura --- */
els.galleryBtn.addEventListener("click", () => els.galleryInput.click());

function onFileInputChange(event) {
  const file = event.target.files && event.target.files[0];
  if (file) handleFile(file);
  event.target.value = ""; // permite volver a elegir el mismo archivo
}
els.cameraInput.addEventListener("change", onFileInputChange);
els.galleryInput.addEventListener("change", onFileInputChange);

/* --- Vista previa --- */
els.analyzeBtn.addEventListener("click", handleAnalyze);
els.changeBtn.addEventListener("click", backToPicker);

/* --- Delegación de eventos dentro del resultado renderizado --- */
els.resultContent.addEventListener("click", (event) => {
  const button = event.target.closest('[data-action="rescan"]');
  if (button) resetScanner();
});

// Edición del nombre de la especie (el input es editable)
els.resultContent.addEventListener("input", (event) => {
  if (event.target.id !== "species-input" || !currentResult) return;
  currentResult.species = currentResult.species || { name: "" };
  currentResult.species.name = event.target.value;

  const entry = historyItems.find((item) => item.id === currentEntryId);
  if (entry) entry.result.species.name = event.target.value;
});

els.resultContent.addEventListener("change", (event) => {
  if (event.target.id !== "species-input" || !currentResult) return;

  const clean = event.target.value.trim();
  currentResult.species.name = clean || "Especie sin identificar";
  event.target.value = currentResult.species.name;

  const entry = historyItems.find((item) => item.id === currentEntryId);
  if (entry) entry.result.species.name = currentResult.species.name;

  saveHistory();
  renderHistory();
});

/* --- Historial: abrir un escaneo guardado --- */
els.historyList.addEventListener("click", (event) => {
  const button = event.target.closest(".history-item");
  if (!button) return;

  const entry = historyItems.find((item) => item.id === button.dataset.id);
  if (!entry) return;

  currentEntryId = entry.id;
  showResult(entry.result);
  scrollToResultIfMobile();
});

/* --- Historial: borrar todo --- */
els.clearHistoryBtn.addEventListener("click", () => {
  if (!window.confirm("¿Borrar todo el historial de escaneos?")) return;

  historyItems = [];
  saveHistory();
  renderHistory();
  showToast("Historial borrado");
});

/* --- Arranque --- */
document.addEventListener("DOMContentLoaded", () => {
  renderHistory();
});
