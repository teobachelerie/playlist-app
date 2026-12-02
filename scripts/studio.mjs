#!/usr/bin/env node
// Ajoute les titres demandés depuis l'app (bouton "+") puis les publie
// (commit + push → Vercel redéploie, les titres arrivent sur le téléphone).
//
// Usage : npm run studio            → traite la file d'attente, publie, s'arrête
//         npm run studio -- --manuel → en plus, ajout à la main par lien YouTube
//                                      (titre détecté automatiquement, à
//                                      confirmer ou corriger ; Ctrl+C pour finir)

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MANUEL = process.argv.includes("--manuel");
const rl = MANUEL ? createInterface({ input: process.stdin, output: process.stdout }) : null;

const QUEUE_PREFIX = "queue/";

// Traite les titres demandés depuis l'app (bouton "+" sur le site) avant de
// passer en mode interactif — nécessite BLOB_READ_WRITE_TOKEN (même que pour
// add-track). Si le token n'est pas chargé, ou si la file est vide, on passe
// directement à la suite sans bloquer.
// Même identifiant que add-track (artiste-titre), pour repérer les doublons.
function slugify(str) {
  return str
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

function existingIds() {
  const manifest = JSON.parse(readFileSync("data/manifest.json", "utf-8"));
  return new Set(manifest.map((t) => t.id));
}

// Renvoie les titres réellement ajoutés.
async function processRemoteQueue() {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    console.log("✗ BLOB_READ_WRITE_TOKEN introuvable (.env.local) — file d'attente ignorée.\n");
    return [];
  }

  const { list, del } = await import("@vercel/blob");
  // Chaque demande est un fichier à part dans queue/ (nom avec suffixe
  // aléatoire). Ancien format accepté aussi : un tableau de demandes.
  const { blobs } = await list({ prefix: QUEUE_PREFIX, token });
  if (blobs.length === 0) {
    console.log("File d'attente vide — rien à ajouter depuis l'app.\n");
    return [];
  }
  blobs.sort((a, b) => new Date(a.uploadedAt).getTime() - new Date(b.uploadedAt).getTime());

  const added = [];
  console.log(`📥 ${blobs.length} demande(s) en attente depuis l'app :\n`);
  for (const blob of blobs) {
    const res = await fetch(blob.url, { cache: "no-store" });
    if (!res.ok) continue;
    const data = await res.json();
    const items = Array.isArray(data) ? data : [data];
    let allDone = true;
    for (const { url, title, artist } of items) {
      if (existingIds().has(slugify(`${artist}-${title}`))) {
        console.log(`✓ ${title} — ${artist} : déjà dans la playlist.\n`);
        continue;
      }
      console.log(`→→→ ${title} — ${artist}`);
      const code = await runAddTrack(url, title, artist);
      if (code === 0) added.push(`${title} — ${artist}`);
      else allDone = false;
      console.log("");
    }
    // Demande retirée une fois tous ses titres présents dans la playlist.
    if (allDone) await del(blob.url, { token });
  }
  return added;
}

// Publie la playlist : commit du manifest + push sur main (Vercel redéploie).
async function publish(added) {
  if (added.length === 0) return;
  console.log("→ Publication (commit + push)…");
  try {
    await execFileAsync("git", ["add", "data/manifest.json"]);
    await execFileAsync("git", ["commit", "-m", `Ajout : ${added.join(", ")}`]);
    await execFileAsync("git", ["push", "origin", "HEAD:main"]);
    console.log("✓ Publié — les titres arrivent dans l'app d'ici 1 à 2 minutes.\n");
  } catch (err) {
    console.log("✗ Publication impossible :", err.stderr?.trim() || err.message);
    console.log("  Les titres sont ajoutés sur le Mac mais pas encore dans l'app.\n");
  }
}

async function getYoutubeTitle(url) {
  try {
    const { stdout } = await execFileAsync("yt-dlp", ["--no-playlist", "--get-title", url], {
      timeout: 20000,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

// Les titres YouTube suivent souvent "Artiste - Titre" — on tente de
// découper là-dessus, sans certitude (beaucoup de vidéos ne suivent pas ce
// format, d'où la confirmation manuelle juste après).
function guessArtistTitle(rawTitle) {
  const parts = rawTitle.split(/\s[-–]\s/);
  if (parts.length >= 2) {
    return { artist: parts[0].trim(), title: parts.slice(1).join(" - ").trim() };
  }
  return { artist: "", title: rawTitle };
}

function runAddTrack(url, title, artist) {
  return new Promise((resolve) => {
    const child = spawn("npm", ["run", "add-track", "--", url, title, artist], {
      stdio: "inherit",
    });
    child.on("close", resolve);
  });
}

async function main() {
  console.log("🎵 Ajout des titres demandés depuis l'app\n");

  const added = await processRemoteQueue();
  await publish(added);

  if (!MANUEL) {
    if (added.length === 0) console.log("Rien de nouveau à publier.");
    console.log("Terminé. (Ajout à la main par lien : npm run studio -- --manuel)");
    return;
  }

  console.log("Mode manuel — Ctrl+C pour arrêter.\n");
  while (true) {
    const url = (await rl.question("Lien YouTube : ")).trim();
    if (!url) continue;
    if (!url.startsWith("http")) {
      console.log("✗ Ça ne ressemble pas à un lien, réessaie.\n");
      continue;
    }

    console.log("  (recherche du titre sur YouTube…)");
    const rawTitle = await getYoutubeTitle(url);
    let guess = { artist: "", title: "" };
    if (rawTitle) {
      guess = guessArtistTitle(rawTitle);
      console.log(`  Trouvé : "${rawTitle}"`);
    } else {
      console.log("  (impossible de détecter le titre automatiquement, entre-le à la main)");
    }

    const titleAnswer = (await rl.question(`Titre${guess.title ? ` [${guess.title}]` : ""} : `)).trim();
    const title = titleAnswer || guess.title;

    const artistAnswer = (await rl.question(`Artiste${guess.artist ? ` [${guess.artist}]` : ""} : `)).trim();
    const artist = artistAnswer || guess.artist;

    if (!title || !artist) {
      console.log("✗ Titre et artiste sont obligatoires, ce titre est ignoré.\n");
      continue;
    }

    console.log("");
    const code = await runAddTrack(url, title, artist);
    if (code === 0) await publish([`${title} — ${artist}`]);
    console.log("\n---\n");
  }
}

main();
