// Debug script to check feature extraction and matching

import fs from 'fs';
import path from 'path';

import { SurveyScreenshotManager, initSurveyPipeline } from './matching-pipeline.js';

const screenshotDir = 'C:\\Users\\LENOVO\\Desktop\\google map survey';

// Find screenshot files
const files = fs.readdirSync(screenshotDir).filter(f => f.endsWith('.jpg'));
const testPaths = files.slice(0, 5).map(f => path.join(screenshotDir, f));

console.log('Testing feature extraction and matching for', testPaths.length, 'screenshots');

// Initialize manager
const manager = initSurveyPipeline(testPaths, testPaths.length, (loaded, total, filename, stage) => {
  console.log(`[${stage}] ${loaded}/${total}`);
});

// Load features
await manager.loadScreenshots();

// Match first pair
const pathArray = Array.from(manager.features.keys());
const pathA = pathArray[0];
const pathB = pathArray[1];

console.log('\\nMatching', pathA, 'vs', pathB);

const matches = manager.matchFeatures(
  manager.features.get(pathA),
  manager.features.get(pathB),
  0.6
);

console.log('Matches (threshold 0.6):', matches.length);

if (matches.length > 0) {
  console.log('First match queryIdx:', matches[0].queryIdx);
  console.log('First match trainIdx:', matches[0].trainIdx);
  console.log('First match distance:', matches[0].distance.toFixed(4));
  console.log('Query feature descriptor:', Array.from(manager.features.get(pathA)[matches[0].queryIdx].descriptor).map(v => v.toFixed(3)));
  console.log('Train feature descriptor:', Array.from(manager.features.get(pathB)[matches[0].trainIdx].descriptor).map(v => v.toFixed(3)));
}

// Also try with lower threshold
const matchesLoose = manager.matchFeatures(
  manager.features.get(pathA),
  manager.features.get(pathB),
  0.3
);
console.log('\\nMatches with threshold 0.3:', matchesLoose.length);
