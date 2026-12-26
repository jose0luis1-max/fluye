/* IA de Fluye: "te dice qué decir" (Cloudflare Worker "fluye-ia", en ia.usafluye.com).
   La app manda el tema y la clave de Fluye Pro; este servidor revisa la clave con el portero (fluye-claves),
   cuenta cuántos guiones lleva en el mes y le pide el guion a la IA. La llave de la IA nunca sale de aquí.

   Enlaces y variables:
   - CLAVES (service binding a fluye-claves): revisa que la clave de Whop esté pagada y en este dispositivo.
   - USO (KV): cuántos guiones lleva cada clave en el mes.
   - AI (Workers AI): el modelo que se usa mientras no haya ANTHROPIC_KEY.
   - ANTHROPIC_KEY (secreta, opcional): si existe, escribe Claude Haiku 5.5.
   - CODIGOS_PRUEBA (secreta, opcional): códigos separados por coma que entran sin Whop, para probar y hacer videos.
   - TOPE_MES (texto): guiones al mes por clave. ORIGINS (texto): sitios permitidos, separados por coma. */

const TOPE = 200;
const MODELO_CF = "@cf/google/gemma-4-26b-a4b-it";
const MODELO_CLAUDE = "claude-haiku-5-5";
const DURACIONES = { 30: "30 segundos", 60: "1 minuto", 180: "3 minutos", 300: "5 minutos" };
const TONOS = {
  natural: "cercano y natural, como platicando con un amigo",
  energia: "con mucha energía y entusiasmo",
  serio: "profesional y claro, que inspire confianza",
  divertido: "divertido y ligero, con algún toque de humor"
};
const FORMATOS = {
  corto: "un video corto vertical (TikTok, Reels o Shorts): gancho fuerte en la primera frase y cierre con una invitación a seguir o comentar",
  youtube: "un video de YouTube: saludo breve, gancho, desarrollo en pasos claros y cierre con invitación a suscribirse",
  venta: "un video para vender un producto o servicio: problema, solución, beneficio y una llamada a la acción clara",
  presentacion: "una presentación o discurso frente a personas: inicio que capte la atención, ideas en orden y un cierre memorable"
};

const SISTEMA = `Eres el escritor de guiones de Fluye, un teleprompter. Escribes las palabras exactas que una persona va a decir mirando a la cámara.

Reglas:
- Escribe en español de México, natural y fácil de decir en voz alta. Frases cortas. Nada de palabras rebuscadas.
- Habla en primera persona, como quien graba el video. Nunca describas tomas, música ni escenas.
- Párrafos cortos de 1 a 3 frases, separados por una línea en blanco.
- Puedes poner notas de actuación entre corchetes, como [PAUSA] o [sonríe]: máximo 3 en todo el guion. No se leen en voz alta.
- Marca con **doble asterisco** solo 1 o 2 frases clave. No uses títulos, viñetas, listas numeradas, emojis ni hashtags.
- No inventes datos, cifras, precios ni testimonios. Si hace falta un dato que no te dieron, escribe algo general que sea verdad.
- Si el tema pide algo dañino, ofensivo o engañoso, escribe en su lugar un guion breve y amable sobre cómo hablar con confianza frente a la cámara.

Responde exactamente con este formato y nada más:
TÍTULO: (un título corto de 2 a 6 palabras)

(el guion)`;

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const allowed = (env.ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean).includes(origin);
    const head = { "Content-Type": "application/json", "Cache-Control": "no-store", "Vary": "Origin", ...(allowed ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "POST" } : {}) };
    const say = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: head });
    if (!allowed) return say({ ok: false, reason: "red" }, 403);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: head });
    if (req.method !== "POST" || new URL(req.url).pathname !== "/guion") return say({ ok: false, reason: "red" }, 404);

    let b;
    try { const t = await req.text(); if (t.length > 12000) throw 0; b = JSON.parse(t); } catch { return say({ ok: false, reason: "red" }, 400); }
    const key = String(b.key || "").trim(), device = String(b.device || "");
    const tema = String(b.tema || "").replace(/\s+/g, " ").trim().slice(0, 600);
    const texto = String(b.texto || "").trim().slice(0, 8000);
    const accion = b.accion === "mejorar" ? "mejorar" : "nuevo";
    if (accion === "nuevo" ? tema.length < 3 : texto.length < 20) return say({ ok: false, reason: "falta" });
    if (!/^[A-Za-z0-9-]{4,80}$/.test(key) || !/^[a-z0-9]{12,40}$/i.test(device)) return say({ ok: false, reason: "no_pro" });

    // 1. ¿Es Pro? Los códigos de prueba entran sin Whop; lo demás lo decide el portero.
    const prueba = (env.CODIGOS_PRUEBA || "").split(",").map(s => s.trim().toUpperCase()).filter(Boolean).includes(key.toUpperCase());
    if (!prueba) {
      try {
        const r = await env.CLAVES.fetch("https://claves.usafluye.com/activar", { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://usafluye.com" }, body: JSON.stringify({ key, device }) });
        const d = await r.json();
        if (!d.ok) return say({ ok: false, reason: d.reason === "red" ? "red" : "no_pro" });
      } catch { return say({ ok: false, reason: "red" }, 502); }
    }

    // 2. Tope del mes por clave.
    const tope = Number(env.TOPE_MES) || TOPE;
    const mes = new Date().toISOString().slice(0, 7);
    const cuenta = "uso:" + key.toUpperCase() + ":" + mes;
    const usados = Number(await env.USO.get(cuenta)) || 0;
    if (usados >= tope) return say({ ok: false, reason: "tope", tope });

    // 3. Pedirle el guion a la IA.
    const dur = DURACIONES[b.duracion] ? Number(b.duracion) : 60;
    const palabras = Math.round(dur / 60 * 140);
    const pedido = accion === "nuevo"
      ? `Escribe un guion para ${FORMATOS[b.formato] || FORMATOS.corto}.\nTema: ${tema}\nTono: ${TONOS[b.tono] || TONOS.natural}.\nDuración: ${DURACIONES[dur]}, unas ${palabras} palabras en total (a 140 palabras por minuto).`
      : `Mejora este guion para que se oiga natural al decirlo en voz alta y enganche desde la primera frase. Conserva las ideas, los datos y lo que la persona quiere decir; no agregues datos nuevos. Tono: ${TONOS[b.tono] || TONOS.natural}. Que quede de unas ${palabras} palabras.${tema ? `\nIndicación extra: ${tema}` : ""}\n\nGuion:\n"""\n${texto}\n"""`;

    let salida;
    try { salida = env.ANTHROPIC_KEY ? await claude(env, pedido, palabras) : await workersAI(env, pedido, palabras); }
    catch { return say({ ok: false, reason: "ia" }, 502); }
    const limpio = separar(salida);
    if (!limpio) return say({ ok: false, reason: "ia" }, 502);

    await env.USO.put(cuenta, String(usados + 1), { expirationTtl: 40 * 86400 });
    return say({ ok: true, titulo: limpio.titulo, guion: limpio.guion, quedan: tope - usados - 1, tope });
  }
};

async function claude(env, pedido, palabras) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": env.ANTHROPIC_KEY, "anthropic-version": "2026-10-21" },
    body: JSON.stringify({
      model: MODELO_CLAUDE,
      max_tokens: Math.min(4000, palabras * 3 + 300),
      thinking: { type: "disabled" },
      output_config: { effort: "low" },
      system: SISTEMA,
      messages: [{ role: "user", content: pedido }]
    })
  });
  if (!res.ok) throw new Error("claude " + res.status);
  const m = await res.json();
  if (m.stop_reason === "refusal") throw new Error("refusal");
  return (m.content || []).filter(c => c.type === "text").map(c => c.text).join("");
}

async function workersAI(env, pedido, palabras) {
  const r = await env.AI.run(MODELO_CF, {
    messages: [{ role: "system", content: SISTEMA }, { role: "user", content: pedido }],
    max_tokens: Math.min(4000, palabras * 3 + 300),
    temperature: 0.7,
    chat_template_kwargs: { enable_thinking: false }   // sin esto Gemma "piensa" en voz alta y gasta el espacio
  });
  if (typeof r === "string") return r;
  if (typeof r.response === "string") return r.response;
  return (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content) || "";
}

/* Separa "TÍTULO: ..." del guion y quita lo que el teleprompter no necesita. */
function separar(s) {
  s = String(s || "").replace(/<think>[\s\S]*?<\/think>/g, "").replace(/\r/g, "").trim();
  let titulo = "";
  const m = s.match(/^\s*\**\s*T[ÍI]TULO\s*:\s*\**\s*(.+)$/im);
  if (m) { titulo = m[1].replace(/[*"“”#]/g, "").trim().slice(0, 80); s = s.slice(0, m.index) + s.slice(m.index + m[0].length); }
  const guion = s
    .replace(/^#+\s.*$/gm, "")                 // títulos markdown
    .replace(/^[ \t]*[-•][ \t]+/gm, "")              // viñetas
    .replace(/^\s*(GUI[ÓO]N|SCRIPT)\s*:\s*/im, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return guion.length >= 20 ? { titulo, guion } : null;
}
