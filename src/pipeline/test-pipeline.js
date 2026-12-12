// Test Script for Image Matching Pipeline
// Uses perceptual hashing (dHash) for robust screenshot matching
// Processes all 53 screenshots from the UNILORIN Google Maps survey

import fs from 'fs';
import path from 'path';

// Import just the functions we need
import { computePerceptualHash, hashSimilarity } from './image-preloader.js';

const screenshotDir = 'C:\\Users\\LENOVO\\Desktop\\google map survey';
const files = fs.readdirSync(screenshotDir).filter(f => f.endsWith('.jpg'));

console.log(`Found ${files.length} screenshot files`);

// Compute hashes for all screenshots
const testFiles = files.map(f => path.join(screenshotDir, f));

console.log(`Computing hashes for ${testFiles.length} screenshots...`);

const hashes = [];
let loaded = 0;

const loadPromises = testFiles.map((file, idx) => {
  return computePerceptualHash(file).then(hash => {
    hashes.push({ path: file, hash });
    loaded++;
    if (loaded % 10 === 0 || idx === testFiles.length - 1) {
      console.log(`[hash] ${loaded}/${testFiles.length} - ${path.basename(file)}: ${hash}`);
    }
    return hash;
  });
});

await Promise.all(loadPromises);

// Now compare all pairs
console.log('\\nComparing all ' + (hashes.length * (hashes.length - 1) / 2) + ' pairs...');
let matchCount = 0;
const totalPairs = (hashes.length * (hashes.length - 1)) / 2;

for (let i = 0; i < hashes.length; i++) {
  for (let j = i + 1; j < hashes.length; j++) {
    const similarity = hashSimilarity(hashes[i].hash, hashes[j].hash);
    if (similarity >= 0.3) {
      matchCount++;
    }
  }
}

// Also compute statistics at various thresholds
console.log('\\n=== SIMILARITY THRESHOLD ANALYSIS ===');
console.log(`Total pairs: ${totalPairs.toFixed(1)}`);
console.log(`Pairs with similarity >= 0.3: ${matchCount} (${(matchCount/totalPairs*100).toFixed(1)}%)`);

// Lower thresholds
let matchCount05 = 0;
let matchCount04 = 0;
let matchCount02 = 0;

for (let i = 0; i < hashes.length; i++) {
  for (let j = i + 1; j < hashes.length; j++) {
    const similarity = hashSimilarity(hashes[i].hash, hashes[j].hash);
    if (similarity >= 0.5) matchCount05++;
    if (similarity >= 0.4) matchCount04++;
    if (similarity >= 0.2) matchCount02++;
  }
}

console.log(`Pairs with similarity >= 0.5: ${matchCount05} (${(matchCount05/totalPairs*100).toFixed(1)}%)`);
console.log(`Pairs with similarity >= 0.4: ${matchCount04} (${(matchCount04/totalPairs*100).toFixed(1)}%)`);
console.log(`Pairs with similarity >= 0.2: ${matchCount02} (${(matchCount02/totalPairs*100).toFixed(1)}%)`);

// Show some high-similarity matches
console.log('\\n=== HIGH SIMILARITY MATCHES (>= 0.5) ===');
for (let i = 0; i < hashes.length; i++) {
  for (let j = i + 1; j < hashes.length; j++) {
    const similarity = hashSimilarity(hashes[i].hash, hashes[j].hash);
    if (similarity >= 0.5) {
      const a = path.basename(hashes[i].path);
      const b = path.basename(hashes[j].path);
      console.log(`  ${a} vs ${b}: ${(similarity * 100).toFixed(1)}% similarity`);
    }
  }
}

// Show some example low matches
console.log('\\n=== LOW SIMILARITY MATCHES (0.3 - 0.5) ===');
let count = 0;
for (let i = 0; i < hashes.length; i++) {
  for (let j = i + 1; j < hashes.length; j++) {
    const similarity = hashSimilarity(hashes[i].hash, hashes[j].hash);
    if (similarity >= 0.3 && similarity < 0.5) {
      const a = path.basename(hashes[i].path);
      const b = path.basename(hashes[j].path);
      console.log(`  ${a} vs ${b}: ${(similarity * 100).toFixed(1)}% similarity`);
      if (++count >= 5) break;
    }
  }
  if (count >= 5) break;
}

console.log('\\n=== TEST COMPLETE ===');