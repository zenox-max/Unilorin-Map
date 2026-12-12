// Test Script for Image Matching Pipeline
// Verifies the matching pipeline works with the 53 survey screenshots
// Uses perceptual hashing (dHash) for robust matching - no gradient issues

import fs from 'fs';
import path from 'path';
import { runSurveyPipeline } from './matching-pipeline.js';

// Find screenshot files
const screenshotDir = 'C:\\Users\\LENOVO\\Desktop\\google map survey';
const files = fs.readdirSync(screenshotDir).filter(f => f.endsWith('.jpg'));

console.log(`Found ${files.length} screenshot files`);
console.log(`First 5: ${files.slice(0, 5).join(', ')}`);
console.log(`Last 5: ${files.slice(-5).join(', ')}`);

// Run the full pipeline on all 53 screenshots (or a subset for speed)
const numScreenshots = 53; // Process all for complete results

const pipeline = runSurveyPipeline(files.map(f => path.join(screenshotDir, f)), {
  minSimilarity: 0.3 // threshold - lower = more matches but noisier
}, (loaded, total, filename, stage) => {
  const filenameOnly = filename ? path.basename(filename) : 'unknown';
  console.log(`[${stage}] ${loaded}/${total} - ${filenameOnly}`);
});

// Display results
pipeline.then(result => {
  const summary = result.summary;
  console.log('\n=== PIPELINE SUMMARY ===');
  console.log(`Total screenshots: ${summary.totalScreenshots}`);
  console.log(`Screenshots with hashes: ${summary.screenshotsWithHashes}`);
  console.log(`Total pairs tested: ${summary.totalPairs}`);
  console.log(`Valid matches found: ${summary.matchedPairs}`);
  console.log(`Valid pair rate: ${(summary.validMatchRate * 100).toFixed(1)}%`);
  console.log(`Average similarity: ${(summary.averageSimilarity * 100).toFixed(1)}%`);
  
  // Show valid matches
  const validMatches = result.validMatches;
  console.log(`\nValid matches (similarity >= 0.3): ${validMatches.length}`);
  
  if (validMatches.length > 0) {
    console.log('\nSample valid matches:');
    for (let i = 0; i < Math.min(5, validMatches.length); i++) {
      const m = validMatches[i];
      console.log(`  - ${path.basename(m.screenshotA)} vs ${path.basename(m.screenshotB)}`);
      console.log(`    Similarity: ${(m.similarity * 100).toFixed(1)}%`);
      console.log(`    Hamming distance: ${(1 - m.similarity) * 64} / 64 bits`);
    }
  }
  
  // Show some low-similarity pairs (for reference)
  const allResults = result.allMatches;
  const lowSimilarity = Array.from(allResults.values()).filter(r => r.similarity < 0.3 && r.similarity > 0);
  console.log(`\nLow similarity pairs (below 0.3): ${lowSimilarity.length}`);
  
  console.log('\n=== TEST COMPLETE ===');
}).catch(err => {
  console.error('Pipeline error:', err);
  console.error(err.stack);
});