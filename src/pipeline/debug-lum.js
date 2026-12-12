// Debug script to examine luminance extraction

import fs from 'fs';
import path from 'path';

import { SurveyScreenshotManager, initSurveyPipeline } from './matching-pipeline.js';

const screenshotDir = 'C:\\Users\\LENOVO\\Desktop\\google map survey';
const files = fs.readdirSync(screenshotDir).filter(f => f.endsWith('.jpg')).slice(0, 2);

async function test() {
  const manager = initSurveyPipeline(
    files.map(f => path.join(screenshotDir, f)),
    2,
    () => {}
  );
  
  await manager.loadScreenshots();
  
  const pathArray = Array.from(manager.features.keys());
  const featuresA = manager.features.get(pathArray[0]);
  
  console.log('First feature descriptor:', Array.from(featuresA[0].descriptor).map(v => v.toFixed(4)));
  console.log('First feature x,y:', featuresA[0].x.toFixed(0), featuresA[0].y.toFixed(0));
  console.log('First feature orientation:', featuresA[0].orientation.toFixed(3));
  
  // Check the gray values at the feature location
  // We need to access the internal gray array - not directly available
  // Let me check by looking at the feature extraction logic differently
  
  // Let's check what the luminance values look like by examining a small sample
  console.log('');
  console.log('Checking if descriptors are all zero across features:');
  let zeroCount = 0;
  for (let i = 0; i < Math.min(10, featuresA.length); i++) {
    const allZero = featuresA[i].descriptor.every(v => v === 0);
    if (allZero) zeroCount++;
    console.log('  Feature', i, ': all zeros =', allZero);
  }
  console.log('  Total zero descriptors in first 10:', zeroCount);
}

test();