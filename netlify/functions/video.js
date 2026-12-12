// KARAT — lancement d'une vidéo (Gemini Omni), réservé aux abonnés (vidéos incluses chaque semaine).
// Fournisseur choisi par la variable VIDEO_PROVIDER : « google » (défaut) ou « atlas ».
//   google : GOOGLE_API_KEY (clé Google AI Studio). La génération tourne dans video-background (arrière-plan).
//   atlas  : ATLAS_API_KEY, VIDEO_MODEL (défaut google/veo3.1/text-to-video), VIDEO_AUDIO (défaut « true »).
// Règle : Essentiel inclut 6 vidéos par semaine, Pro 8, Expert 12 ; au-delà, la génération attend la semaine suivante.
// Le quota n'est décompté qu'une fois la génération acceptée par le fournisseur.
// video-result.js suit la génération, sauvegarde la vidéo et rend le quota si elle échoue.
// Vidéos illimitées : accordées par l'administrateur (page Attributions), sans quota ni crédits.
//   xai    : XAI_API_KEY, XAI_VIDEO_MODEL (défaut grok-imagine-video-1.5-lite), son inclus sauf VIDEO_AUDIO=false.
// Variables communes : STRIPE_SECRET_KEY, NETLIFY_TOKEN + SITE_ID (si besoin).

const { getStore } = require("@netlify/blobs");
const { planFor, cleanEmail } = require("./_shared/acces");
const { jobKey, refKey, refundOnce } = require("./_shared/videojob");
const crypto = require("crypto");

const PROVIDER = ["atlas", "xai"].includes((process.env.VIDEO_PROVIDER || "google").toLowerCase()) ? (process.env.VIDEO_PROVIDER || "").toLowerCase() : "google";
// Gemini Omni remplace Veo 3.1 (préversions arrêtées le 22 octobre 2026) : le modèle est choisi dans video-background.js.
// Ce fichier ne lance pas la génération : il enregistre la demande puis appelle video-background.js
const ATLAS_GENERATE = "https://api.atlascloud.ai/api/v1/model/generateVideo";
const XAI_GENERATE = "https://api.x.ai/v1/videos/generations";
// Vidéos incluses par semaine selon l'offre (0 = aucune vidéo incluse ; Infinity = illimité).
// Doit rester identique à VIDEO_WEEKLY dans app.js.
const VIDEO_WEEKLY = { essentiel: 6, pro: 8, expert: 12, admin: Infinity };
const RATIOS = ["16:9", "9:16"];

const blobStore = (name) => (process.env.NETLIFY_TOKEN && process.env.SITE_ID)
  ? getStore({ name, siteID: process.env.SITE_ID, token: process.env.NETLIFY_TOKEN })
  : getStore(name);

const json = (statusCode, body) => ({
  statusCode,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  body: JSON.stringify(body),
});

// Semaine ISO (lundi au dimanche, en UTC) : 2025-W03 par exemple
function isoWeek(d){
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = x.getUTCDay() || 7;
  x.setUTCDate(x.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(x.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((x - yearStart) / 86400000 + 1) / 7);
  return x.getUTCFullYear() + "-W" + String(week).padStart(2, "0");
}
const weekKey = (email) => "videoweek|" + encodeURIComponent(email) + "|" + isoWeek(new Date());
// Une demande perdue (bloquée, échouée, ou jamais enregistrée) rend son quota au prochain passage,
// même si l'abonné ne revient pas la consulter. Les vidéos enregistrées (« saved ») ne sont jamais touchées.
const DEMANDE_PERDUE_MS = 20 * 60 * 1000;
async function rendreDemandesBloquees(email){
  try {
    const store = blobStore("karat-videos");
    const prefix = "job|" + encodeURIComponent(email) + "|";
    let vues = 0;
    for await (const page of store.list({ prefix, paginate: true })) {
      for (const b of (page.blobs || [])) {
        if (++vues > 300) return;
        const job = await store.get(b.key, { type: "json" });
        if (!job || job.refunded || job.source !== "quota") continue;
        const now = Date.now();
        const bloquee = (job.status === "queued" || job.status === "processing") && now - (job.createdAt || 0) >= DEMANDE_PERDUE_MS;
        const echouee = job.status === "failed";
        const enregistrementBloque = job.status === "saving" && now - (job.savingAt || 0) > 10 * 60 * 1000;
        const pretePerdue = job.status === "ready" && now - (job.readyAt || 0) > 3 * 60 * 1000;
        if (!(bloquee || echouee || enregistrementBloque || pretePerdue)) continue;
        await refundOnce(email, b.key.slice(prefix.length));
      }
    }
  } catch (e) { console.error("KARAT video: rendu des demandes bloquées", e && e.message); }
}
// Vidéos illimitées accordées par l'administrateur (admin-grant) : ni quota, ni crédits
async function isUnlimited(email){
  try {
    const u = await blobStore("karat-videounl").get("unl|" + encodeURIComponent(email), { type: "json" });
    return !!(u && u.on === true);
  } catch (e) { console.error("KARAT video: lecture illimité", e.message); return false; }
}
// Nom de fichier sûr pour les clés de stockage
const safeName = (name) => String(name).replace(/[^\w.-]/g, "_");

// Déclenche video-background.js : la réponse 202 arrive tout de suite, la génération se poursuit sans bloquer
async function startBackground(event, email, id) {
  const base = process.env.URL || (event.headers && event.headers.host ? "https://" + event.headers.host : "");
  if (!base) return false;
  try {
    const r = await fetch(base + "/.netlify/functions/video-background", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, id }),
    });
    return r.status === 202 || r.ok;
  } catch (e) {
    console.error("KARAT video: lancement en arrière-plan", e.message);
    return false;
  }
}

const DOC_RE = /(carte|pi[eè]ce)\s+d'identit[eé]|passeport|permis\s+de\s+conduire|titre\s+de\s+s[eé]jour|carte\s+vitale|acte\s+de\s+naissance|convocation|\bfaux\s+(document|papier|billet|dipl[oô]me|passeport|permis|justificatif|cachet)|cachet\s+(officiel|de\s+la|de\s+l'|du\s+minist)|(affiche|flyer|avis|annonce|recrutement|recrute)[^.\n]{0,60}(police|gendarmerie|sheriff|bcso|pr[eé]fecture|mairie|tribunal|minist[eè]re)/i;
const DOC_MSG = "Demande refusée : KARAT ne génère pas de documents officiels (pièce d'identité, convocation, cachet ou affiche d'administration).";
exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Méthode non autorisée" });

  let data;
  try { data = JSON.parse(event.body || "{}"); } catch { return json(400, { error: "Requête invalide" }); }

  const email = cleanEmail(data.email);
  if (!email) return json(401, { error: "Connectez-vous pour générer une vidéo" });

  const prompt = String(data.prompt || "").trim().slice(0, 4000);
  if (prompt.length < 10) return json(400, { error: "Décrivez la vidéo en quelques phrases" });
  if (DOC_RE.test(prompt)) return json(400, { error: DOC_MSG });

  // Vidéos de 8 secondes en 720p uniquement : c'est le réglage vendu
  const durationSeconds = 8;
  const resolution = "720p";
  const aspectRatio = RATIOS.includes(data.aspectRatio) ? data.aspectRatio : "16:9";

  // Images d'exemple facultatives (4 au plus) : la vidéo s'appuie sur ces images (JPG, PNG ou WebP, 3 Mo au plus chacune)
  const DATA_IMG = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
  const rawRefs = Array.isArray(data.refs) ? data.refs : (data.ref ? [data.ref] : []);
  if (rawRefs.length > 4) return json(400, { error: "Vous pouvez ajouter 4 images d'exemple au maximum." });
  const refs = [];
  for (const r of rawRefs) {
    if (typeof r !== "string" || r.length > 4000000 || !DATA_IMG.test(r)) return json(400, { error: "Image d'exemple refusée : utilisez une photo JPG, PNG ou WebP de 3 Mo au plus." });
    refs.push(r);
  }
  // Limite totale : la requête reste sous la taille maximale d'une fonction Netlify
  if (refs.reduce((s, r) => s + r.length, 0) > 5500000) return json(400, { error: "Les images d'exemple sont trop lourdes au total. Ajoutez des photos plus petites ou moins nombreuses." });
  if (refs.length && PROVIDER === "atlas") return json(400, { error: "Les images d'exemple ne sont pas prises en charge avec ce fournisseur vidéo." });
  if (refs.length > 1 && PROVIDER === "xai") return json(400, { error: "Avec xAI, une seule image d'exemple est prise en charge pour l'instant." });

  // L'offre est vérifiée sur le serveur, jamais seulement dans le navigateur
  let plan = null;
  try { plan = await planFor(email); } catch (e) { return json(503, { error: "Vérification de l'offre impossible, réessayez" }); }
  // Sans offre : aucune vidéo incluse, la génération est réservée aux abonnés
  const weekly = plan ? VIDEO_WEEKLY[plan] : 0;

  // Demandes restées bloquées : le quota est rendu avant de compter la semaine
  await rendreDemandesBloquees(email);

  // Quota inclus cette semaine
  const store = blobStore("karat-quota");
  const key = weekKey(email);
  let used = 0;
  try { used = ((await store.get(key, { type: "json" })) || {}).n || 0; }
  catch (e) { console.error("KARAT video: lecture du compteur", e.message); }

  const unlimited = await isUnlimited(email);
  if (!unlimited) {
    if (!weekly) return json(402, { error: "Les vidéos sont incluses dans les offres Essentiel, Pro et Expert. Choisissez une offre pour en générer." });
    if (used >= weekly) return json(402, { error: `Vous avez utilisé vos ${weekly} vidéos de cette semaine. Elles se renouvellent lundi prochain.` });
  }
  const source = unlimited ? "illimite" : "quota";

  // Appel du fournisseur choisi
  let name = null, why = "", busy = false;
  try {
    if (PROVIDER === "atlas") {
      const apiKey = process.env.ATLAS_API_KEY;
      if (!apiKey) return json(500, { error: "Génération vidéo non configurée (ATLAS_API_KEY manquante)" });
      const r = await fetch(ATLAS_GENERATE, {
        method: "POST",
        headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: process.env.VIDEO_MODEL || "google/veo3.1/text-to-video",
          prompt,
          aspect_ratio: aspectRatio,
          duration: durationSeconds,
          resolution,
          generate_audio: process.env.VIDEO_AUDIO !== "false",
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.data && d.data.id) name = "atlas:" + String(d.data.id);
      else { why = (d && (d.message || d.error)) || ""; console.error("KARAT video: Atlas refuse", r.status, JSON.stringify(d).slice(0, 500)); }
    } else if (PROVIDER === "xai") {
      // xAI renvoie un identifiant de demande ; la vidéo est suivie par video-result.js
      const apiKey = process.env.XAI_API_KEY;
      if (!apiKey) return json(500, { error: "Génération vidéo non configurée (XAI_API_KEY manquante)" });
      const r = await fetch(XAI_GENERATE, {
        method: "POST",
        headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: process.env.XAI_VIDEO_MODEL || "grok-imagine-video-1.5-lite",
          prompt,
          duration: durationSeconds,
          aspect_ratio: aspectRatio,
          resolution,
          generate_audio: process.env.VIDEO_AUDIO !== "false",
          // Une image d'exemple : la vidéo part de cette image (image-to-video)
          ...(refs.length ? { image: { url: refs[0] } } : {}),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.request_id) name = "xai:" + String(d.request_id);
      else { why = (d.error && (d.error.message || d.error)) || ""; console.error("KARAT video: xAI refuse", r.status, JSON.stringify(d).slice(0, 500)); }
    } else {
      // Gemini Omni ne renvoie pas d'opération à suivre : l'identifiant est créé ici, la génération suit en arrière-plan
      if (!process.env.GOOGLE_API_KEY) return json(500, { error: "Génération vidéo non configurée (GOOGLE_API_KEY manquante)" });
      name = "omni:" + crypto.randomUUID();
    }
  } catch (e) {
    console.error("KARAT video: service injoignable", PROVIDER, e.message);
    return json(502, { error: "Le service vidéo est injoignable" });
  }

  if (!name) {
    // Limite de débit atteinte chez le fournisseur : message clair, et aucun crédit n'est débité
    if (busy) return json(503, { error: "Le service vidéo est très sollicité en ce moment. Réessayez dans quelques minutes : votre quota n'a pas été consommé." });
    return json(502, { error: "Le service vidéo a refusé la demande" + (why ? " : " + String(why).slice(0, 200) : "") });
  }

  const isOmni = name.startsWith("omni:");
  const sid = safeName(name);
  if (isOmni) {
    // La demande est enregistrée avant tout lancement : la fonction d'arrière-plan ne la trouvera qu'ainsi
    try {
      const vstore = blobStore("karat-videos");
      await vstore.setJSON(jobKey(email, sid), { prompt, durationSeconds, aspectRatio, resolution, createdAt: Date.now(), source, refunded: false, status: "queued" });
      if (refs.length) await vstore.setJSON(refKey(email, sid), { refs });
    } catch (e) {
      console.error("KARAT video: écriture de la demande", e.message);
      return json(503, { error: "Demande impossible à enregistrer, réessayez. Votre quota n'a pas été consommé." });
    }
  } else {
    // On garde les informations de la demande, pour les retrouver quand la vidéo est prête
    try {
      await blobStore("karat-videos").setJSON("job|" + encodeURIComponent(email) + "|" + safeName(name), {
        prompt, durationSeconds, aspectRatio, resolution, createdAt: Date.now(), source, refunded: false,
      });
    } catch (e) { console.error("KARAT video: écriture de la demande", e.message); }
  }

  // Décompte, seulement maintenant que la génération est acceptée
  if (source === "quota") {
    try { await store.setJSON(key, { n: used + 1 }); }
    catch (e) { console.error("KARAT video: écriture du compteur", e.message); }
  }

  if (isOmni) {
    const started = await startBackground(event, email, name);
    if (!started) {
      // Le lancement a échoué : le quota est rendu tout de suite
      await refundOnce(email, sid);
      return json(503, { error: "Le service vidéo est indisponible, réessayez. Votre quota n'a pas été consommé." });
    }
  }

  const remaining = source === "quota" && weekly !== Infinity ? weekly - used - 1 : null;
  return json(200, { id: name, remaining, source });
};
