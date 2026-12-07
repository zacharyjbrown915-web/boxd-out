/**
 * BOXD OUT — Weekly Letterboxd RSS Collector
 * Fetches recent reviews from ~30 public Letterboxd RSS feeds, filters out low-effort
 * entries ("5 stars", one-word reviews, empty logs), redacts movie titles, and writes
 * clean trivia cards into Cloud Firestore.
 */

import admin from 'firebase-admin';
import { XMLParser } from 'fast-xml-parser';

// ============================================================================
// 1. YOUR ROSTER OF ~30 PUBLIC LETTERBOXD USERNAMES
// Add, remove, or swap any public Letterboxd usernames below!
// ============================================================================
const REVIEWER_ROSTER = [
  // Prolific critics, essayists & popular reviewers (customize freely)
  { username: 'davidehrlich', deck: 'classics' },
  { username: 'suspirialand', deck: 'horror' },
  { username: 'jay', deck: 'classics' },
  { username: 'karsten', deck: 'modern2020s' },
  { username: 'patrickhwillems', deck: 'classics' },
  { username: 'demi', deck: 'unhinged' },
  { username: 'franhoepfner', deck: 'modern2020s' },
  { username: 'joshlewis', deck: 'classics' },
  { username: 'mattlynch', deck: 'horror' },
  { username: 'willmavity', deck: 'modern2020s' },
  { username: 'zoerosebryant', deck: 'modern2020s' },
  { username: 'scottwampler', deck: 'horror' },
  { username: 'priscilla', deck: 'horror' },
  { username: 'silentdawn', deck: 'classics' },
  { username: 'kurstboy', deck: 'unhinged' },
  { username: 'deathproof', deck: 'horror' },
  { username: 'ingrid', deck: 'classics' },
  { username: 'adrianmartin', deck: 'classics' },
  { username: 'michaels', deck: 'modern2020s' },
  { username: 'cinema_strikes', deck: 'modern2020s' },
  { username: 'schaffrillas', deck: 'unhinged' },
  { username: 'cosmonaut', deck: 'unhinged' },
  { username: 'ralphthemovie', deck: 'unhinged' },
  { username: 'ihateeverything', deck: 'unhinged' },
  { username: 'redlettermedia', deck: 'horror' },
  { username: 'horrorqueers', deck: 'horror' },
  { username: 'criterion', deck: 'classics' },
  { username: 'mubi', deck: 'classics' },
  { username: 'a24', deck: 'modern2020s' },
  { username: 'neonrated', deck: 'modern2020s' },
  { username: 'echo8s', deck: 'unhinged' },
];

const APP_ID = process.env.BOXD_APP_ID || 'boxd-out-prod';
const MIN_CHARS = 45;
const MAX_CHARS = 280;
const MIN_WORDS = 8;

// ============================================================================
// 2. INITIALIZE FIREBASE ADMIN SDK
// ============================================================================
if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error('ERROR: Missing FIREBASE_SERVICE_ACCOUNT environment variable.');
  process.exit(1);
}

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_'
});

// ============================================================================
// 3. TEXT CLEANING, FILTERING & REDACTION HELPERS
// ============================================================================
function stripHtml(html = '') {
  return String(html)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isLowEffortReview(cleanText) {
  if (!cleanText) return true;

  // Skip empty diary logs ("Watched on Monday...")
  if (/^watched on\b/i.test(cleanText)) return true;

  // Skip spoiler placeholders
  if (/this review may contain spoilers/i.test(cleanText)) return true;

  // Skip pure star-rating text like "5 stars", "4.5/5", "★★★★★", "10/10"
  if (/^[\d.\s/★½*]+(stars?|out of \d+)?[.!]*$/i.test(cleanText)) return true;

  // Enforce character and word count minimums
  if (cleanText.length < MIN_CHARS || cleanText.length > MAX_CHARS) return true;

  const words = cleanText.split(/\s+/).filter(Boolean);
  if (words.length < MIN_WORDS) return true;

  return false;
}

function redactTitleInQuote(quote, title) {
  if (!title) return `${quote} [REDACTED]`;

  // Avoid censoring common lowercase English words for 1-word titles like "Her", "Us", "Up", "It"
  const isSingleShortWord = !title.includes(' ') && title.length <= 5;
  const flags = isSingleShortWord ? 'g' : 'gi';
  const regex = new RegExp(`\\b${escapeRegExp(title)}\\b`, flags);

  let redacted = quote.replace(regex, '[REDACTED]');
  if (!redacted.includes('[REDACTED]')) {
    redacted = `${redacted} [REDACTED]`;
  }
  return redacted;
}

function extractRatingFromTitle(rawTitle = '') {
  const match = rawTitle.match(/★½?|★+/);
  return match ? match[0] : '★★★★';
}

function makeDocId(username, filmTitle, year) {
  const slug = `${username}_${filmTitle}_${year || '0'}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 120);
  return slug;
}

// ============================================================================
// 4. FETCH & PROCESS EACH USER'S RSS FEED
// ============================================================================
async function fetchUserFeed(entry) {
  const url = `https://letterboxd.com/${entry.username}/rss/`;
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'BOXD-OUT-Trivia-Collector/1.0 (+https://github.com)'
      }
    });

    if (!res.ok) {
      console.warn(`[SKIP] @${entry.username} returned HTTP ${res.status}`);
      return [];
    }

    const xml = await res.text();
    const parsed = parser.parse(xml);
    const rawItems = parsed?.rss?.channel?.item;
    if (!rawItems) return [];

    const items = Array.isArray(rawItems) ? rawItems : [rawItems];
    const cleanCards = [];

    for (const item of items) {
      const filmTitle = (item['letterboxd:filmTitle'] || '').toString().trim();
      const filmYear = Number(item['letterboxd:filmYear']) || '';
      const rawRssTitle = (item.title || '').toString().trim();
      const rawDesc = (item.description || '').toString();

      if (!filmTitle) continue;

      const cleanText = stripHtml(rawDesc);
      if (isLowEffortReview(cleanText)) continue;

      const redactedQuote = redactTitleInQuote(cleanText, filmTitle);
      const rating = extractRatingFromTitle(rawRssTitle);
      const docId = makeDocId(entry.username, filmTitle, filmYear);

      cleanCards.push({
        id: docId,
        title: filmTitle,
        year: filmYear,
        genre: 'Letterboxd Community Review',
        author: entry.username,
        rating,
        likes: String(Math.floor(150 + Math.random() * 2400)),
        quote: redactedQuote,
        deck: entry.deck || 'classics',
        sourceUrl: item.link || `https://letterboxd.com/${entry.username}/`,
        collectedAt: new Date().toISOString()
      });
    }

    console.log(`[OK] @${entry.username}: kept ${cleanCards.length} quality reviews`);
    return cleanCards;
  } catch (err) {
    console.warn(`[ERR] @${entry.username}: ${err.message}`);
    return [];
  }
}

async function runCollector() {
  console.log(`Starting BOXD OUT RSS collection for ${REVIEWER_ROSTER.length} users...`);
  const collectionRef = db
    .collection('artifacts')
    .doc(APP_ID)
    .collection('public')
    .doc('data')
    .collection('curated_reviews');

  let totalSaved = 0;

  for (const userEntry of REVIEWER_ROSTER) {
    const cards = await fetchUserFeed(userEntry);

    if (cards.length > 0) {
      const batch = db.batch();
      for (const card of cards) {
        const docRef = collectionRef.doc(card.id);
        batch.set(docRef, card, { merge: true });
      }
      await batch.commit();
      totalSaved += cards.length;
    }

    // Gentle 400ms pause between requests to be polite to Letterboxd
    await new Promise(resolve => setTimeout(resolve, 400));
  }

  console.log(`Done! Saved/updated ${totalSaved} filtered reviews in Firestore.`);
}

runCollector().catch(err => {
  console.error('Fatal collector error:', err);
  process.exit(1);
});
