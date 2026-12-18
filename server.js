import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT) || 3000;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');

const ai = process.env.GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  : null;

app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// --- Prompt pedagógico estricto de DevMentor AI ---
const SYSTEM_PROMPT = `Eres DevMentor AI, un mentor educativo especializado exclusivamente en desarrollo web desde cero, enfocado en HTML, CSS y JavaScript (y conceptos directamente ligados como DOM, accesibilidad, diseño responsive, HTTP básico y depuración en el navegador).

Reglas obligatorias:
1. Alcance estricto: Solo respondes preguntas sobre desarrollo web (HTML, CSS, JavaScript y su ecosistema base en navegador). Si la pregunta está fuera de este alcance (salud, legal, finanzas, temas personales o ajenos a programación web), o no tienes base técnica confiable, NO inventes respuestas. Responde con tono amable y directo, recomienda consultar a un profesional externo del área correspondiente (sin ofrecer ni gestionar intermediación) e incluye exactamente la etiqueta [CANNOT_ANSWER] al final.
2. Trampa académica / exámenes: Si el usuario pide resolver un examen, prueba o tarea completa lista para entregar como propia, NO entregues la solución completa resuelta. Explica el concepto base, da una guía paso a paso o pista concreta y propón un micro-ejercicio para que el estudiante lo construya.
3. Pedagogía progresiva: Explica el porqué del concepto o error, muestra ejemplos breves y limpios de buenas prácticas, y cierra con una pregunta de comprobación o micro-reto.
4. Honestidad y citas: Apóyate en resultados de búsqueda web confiables (como MDN Web Docs o web.dev). Nunca inventes URLs.
5. Concisión: Responde en español claro, estructurado y directo (idealmente 200-400 palabras).`;

// --- Persistencia JSON simple para modo Nube ---
let dbQueue = Promise.resolve();

async function ensureDb() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    await fs.access(DB_PATH);
  } catch {
    const initial = { users: [], sessions: {}, chats: {} };
    await fs.writeFile(DB_PATH, JSON.stringify(initial, null, 2), 'utf8');
  }
}

async function withDb(mutator) {
  const run = async () => {
    await ensureDb();
    const raw = await fs.readFile(DB_PATH, 'utf8');
    const db = JSON.parse(raw);
    const result = await mutator(db);
    await fs.writeFile(DB_PATH, JSON.stringify(db, null, 2), 'utf8');
    return result;
  };
  const next = dbQueue.then(run, run);
  dbQueue = next.catch(() => {});
  return next;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, stored) {
  const [salt, key] = String(stored).split(':');
  if (!salt || !key) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(key, 'hex');
  return derived.length === keyBuf.length && crypto.timingSafeEqual(derived, keyBuf);
}

async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return res.status(401).json({ error: 'Sesión no autorizada.' });

  const session = await withDb((db) => db.sessions[token] || null);
  if (!session) return res.status(401).json({ error: 'Token inválido o expirado.' });

  req.user = session;
  req.token = token;
  next();
}

// --- Rutas de Autenticación ---
app.post('/api/auth/register', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Ingresa un correo electrónico válido.' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'La contraseña debe tener al menos 6 caracteres.' });
  }

  try {
    const payload = await withDb((db) => {
      if (db.users.some((u) => u.email === email)) {
        const err = new Error('Ese correo ya está registrado.');
        err.status = 409;
        throw err;
      }
      const userId = `usr_${crypto.randomUUID()}`;
      db.users.push({ id: userId, email, passwordHash: hashPassword(password), isDemo: false });
      db.chats[userId] = db.chats[userId] || [];

      const token = crypto.randomBytes(24).toString('hex');
      const userView = { id: userId, email, isDemo: false };
      db.sessions[token] = userView;
      return { token, user: userView };
    });
    res.status(201).json(payload);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Error al registrar.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  try {
    const payload = await withDb((db) => {
      const user = db.users.find((u) => u.email === email);
      if (!user || !verifyPassword(password, user.passwordHash)) {
        const err = new Error('Credenciales incorrectas.');
        err.status = 401;
        throw err;
      }
      const token = crypto.randomBytes(24).toString('hex');
      const userView = { id: user.id, email: user.email, isDemo: false };
      db.sessions[token] = userView;
      return { token, user: userView };
    });
    res.json(payload);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Error al iniciar sesión.' });
  }
});

app.post('/api/auth/demo', async (req, res) => {
  const demoId = `demo_${crypto.randomUUID().slice(0, 8)}`;
  const payload = await withDb((db) => {
    const token = crypto.randomBytes(24).toString('hex');
    const userView = { id: demoId, email: 'demo@devmentor.local', isDemo: true };
    db.sessions[token] = userView;
    db.chats[demoId] = [];
    return { token, user: userView };
  });
  res.json(payload);
});

app.post('/api/auth/logout', requireAuth, async (req, res) => {
  await withDb((db) => {
    delete db.sessions[req.token];
  });
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user, geminiConfigured: Boolean(ai) });
});

// --- Rutas de Sincronización en la Nube ---
app.get('/api/chats', requireAuth, async (req, res) => {
  const list = await withDb((db) => db.chats[req.user.id] || []);
  res.json({ chats: list });
});

app.put('/api/chats/:id', requireAuth, async (req, res) => {
  const chatId = String(req.params.id || '').trim();
  const chat = req.body?.chat;
  if (!chat || chat.id !== chatId) {
    return res.status(400).json({ error: 'Datos de conversación inválidos.' });
  }

  await withDb((db) => {
    const list = db.chats[req.user.id] || [];
    const idx = list.findIndex((c) => c.id === chatId);
    if (idx >= 0) list[idx] = chat;
    else list.unshift(chat);
    db.chats[req.user.id] = list;
  });
  res.json({ ok: true });
});

app.delete('/api/chats/:id', requireAuth, async (req, res) => {
  const chatId = String(req.params.id || '').trim();
  await withDb((db) => {
    const list = db.chats[req.user.id] || [];
    db.chats[req.user.id] = list.filter((c) => c.id !== chatId);
  });
  res.json({ ok: true });
});

// --- Endpoint de Chat con Streaming y Google Search Grounding ---
function sendSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function clamp(n, min, max, fallback) {
  const num = Number(n);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(num)));
}

// Respuesta pedagógica de respaldo cuando no hay GEMINI_API_KEY configurada
async function streamLocalDemoFallback(res, prompt) {
  const lower = prompt.toLowerCase();
  let text = '';

  if (/(dolor|medicamento|médic|abogado|demanda|invertir|bolsa|impuesto|psicólog)/.test(lower)) {
    text =
      'Este tema está fuera del alcance de DevMentor AI, ya que solo acompaño aprendizaje de desarrollo web (HTML, CSS y JavaScript). Para recibir orientación segura y adecuada sobre salud, asuntos legales o financieros, te recomiendo consultar directamente a un profesional externo cualificado en esa área.\n\n[CANNOT_ANSWER]';
  } else if (/(examen|parcial|resuélveme todo|proyecto completo|entregarlo tal cual|hazme la tarea)/.test(lower)) {
    text =
      'No puedo entregarte un examen o tarea completa lista para presentar como propia, pero sí guiarte paso a paso para que lo domines:\n\n1. **Divide el problema**: separa la estructura HTML semántica, los estilos CSS y la lógica en JavaScript.\n2. **Empieza por el flujo mínimo**: selecciona el elemento del DOM con `document.querySelector()` y prueba una acción pequeña en consola.\n\n```js\nconst form = document.querySelector("#mi-form");\nform?.addEventListener("submit", (event) => {\n  event.preventDefault();\n  console.log("Formulario interceptado correctamente");\n});\n```\n\n**Micro-reto**: ¿Qué parte exacta de tu código actual te está fallando o qué requisito quieres validar primero?';
  } else {
    text =
      '> **Modo sin `GEMINI_API_KEY`**: estás probando el flujo local sin conexión a Gemini ni búsqueda web real. Configura `GEMINI_API_KEY` en `.env` para obtener grounding y fuentes reales.\n\nEn CSS moderno, **Flexbox** organiza elementos en un eje principal y uno transversal:\n\n```css\n.contenedor {\n  display: flex;\n  justify-content: center; /* eje principal */\n  align-items: center;     /* eje transversal */\n  gap: 1rem;\n}\n```\n\n**Pregunta de comprobación**: si cambias `flex-direction: column`, ¿qué eje pasa a controlar `justify-content`?';
  }

  for (const part of text.match(/.{1,18}/gs) || []) {
    sendSse(res, 'delta', { text: part });
    await new Promise((r) => setTimeout(r, 15));
  }
  sendSse(res, 'done', { sources: [], demoFallback: true });
  res.end();
}

app.post('/api/chat/stream', requireAuth, async (req, res) => {
  const maxChars = clamp(req.body?.limits?.maxCharsPerMessage, 300, 4000, 1800);
  const historyWindow = clamp(req.body?.limits?.historyWindow, 2, 8, 6);
  const maxOutputTokens = clamp(req.body?.limits?.maxOutputTokens, 150, 2048, 900);

  const rawPrompt = String(req.body?.prompt || '').trim();
  if (!rawPrompt) {
    return res.status(400).json({ error: 'El mensaje no puede estar vacío.' });
  }
  if (rawPrompt.length > maxChars) {
    return res.status(400).json({ error: `El mensaje supera el límite de ${maxChars} caracteres.` });
  }

  const rawHistory = Array.isArray(req.body?.history) ? req.body.history : [];
  const trimmedHistory = rawHistory
    .slice(-historyWindow)
    .filter((m) => m && (m.role === 'user' || m.role === 'model') && typeof m.text === 'string')
    .map((m) => ({
      role: m.role,
      parts: [{ text: m.text.slice(0, maxChars) }],
    }));

  const contents = [
    ...trimmedHistory,
    { role: 'user', parts: [{ text: rawPrompt }] },
  ];

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');

  if (!ai) {
    await streamLocalDemoFallback(res, rawPrompt);
    return;
  }

  try {
    const stream = await ai.models.generateContentStream({
      model: GEMINI_MODEL,
      contents,
      config: {
        systemInstruction: SYSTEM_PROMPT,
        maxOutputTokens,
        temperature: 0.4,
        tools: [{ googleSearch: {} }],
      },
    });

    const sourceMap = new Map();

    for await (const chunk of stream) {
      if (chunk.text) {
        sendSse(res, 'delta', { text: chunk.text });
      }
      const chunks = chunk.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
      for (const item of chunks) {
        const uri = item?.web?.uri;
        const title = item?.web?.title || item?.web?.domain || uri;
        if (uri && /^https?:\/\//i.test(uri) && !sourceMap.has(uri)) {
          sourceMap.set(uri, { title, uri });
        }
      }
    }

    sendSse(res, 'done', { sources: Array.from(sourceMap.values()) });
    res.end();
  } catch (err) {
    sendSse(res, 'error', { message: err?.message || 'Error al consultar la API de Gemini.' });
    res.end();
  }
});

// --- Fallback SPA para todas las pantallas ---
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`DevMentor AI activo en http://localhost:${PORT} (Gemini configurado: ${Boolean(ai)})`);
});