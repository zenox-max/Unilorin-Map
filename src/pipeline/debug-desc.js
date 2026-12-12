// Debug script to examine descriptor values and distances

import fs from 'fs';
import path from 'path';

import { SurveyScreenshotManager, initSurveyPipeline } from './matching-pipeline.js';

const screenshotDir = 'C:\\Users\\LENOVO\\Desktop\\google map survey';
const files = fs.readdirSync(screenshotDir).filter(f => f.endsWith('.jpg')).slice(0, 3);

async function test() {
  const manager = initSurveyPipeline(
    files.slice(0, 3).map(f => path.join(screenshotDir, f)),
    3,
    () => {}
  );
  
  await manager.loadScreenshots();
  
  // Get features for first two images
  const pathArray = Array.from(manager.features.keys());
  const featuresA = manager.features.get(pathArray[0]);
  const featuresB = manager.features.get(pathArray[1]);
  
  console.log('Image 0 features:', featuresA.length);
  console.log('Image 1 features:', featuresB.length);
  console.log('');
  
  // Check descriptor values
  console.log('Image 0 - first 3 descriptor values:');
  for (let i = 0; i < 3; i++) {
    console.log('  Feature', i, ': ', Array.from(featuresA[i].descriptor).map(v => v.toFixed(4)));
  }
  console.log('');
  console.log('Image 1 - first 3 descriptor values:');
  for (let i = 0; i < 3; i++) {
    console.log('  Feature', i, ': ', Array.from(featuresB[i].descriptor).map(v => v.toFixed(4)));
  }
  console.log('');
  
  // Compute distances between first few features
  console.log('Euclidean distances between first features:');
  for (let i = 0; i < Math.min(3, featuresA.length); i++) {
    for (let j = 0; j < Math.min(3, featuresB.length); j++) {
      const descA = featuresA[i].descriptor;
      const descB = featuresB[j].descriptor;
      let dist = 0;
      for (let k = 0; k < descA.length; k++) {
        const diff = descA[k] - descB[k];
        dist += diff * diff;
      }
      dist = Math.sqrt(dist);
      console.log('  featA[' + i + '] vs featB[' + j + ']: distance = ' + dist.toFixed(4));
    }
  }
  
  // Now try matching with various thresholds
  console.log('');
  console.log('Matching with threshold 1.0 (very loose):');
  const matches = manager.matchFeatures(featuresA, featuresB, 1.0);
  console.log('  Matches:', matches.length);
  
  console.log('Matching with threshold 0.5:');
  const matches2 = manager.matchFeatures(featuresA, featuresB, 0.5);
  console.log('  Matches:', matches2.length);
  
  console.log('Matching with threshold 0.3:');
  const matches3 = manager.matchFeatures(featuresA, featuresB, 0.3);
  console.log('  Matches:', matches3.length);
  
  console.log('Matching with threshold 0.1:');
  const matches4 = manager.matchFeatures(featuresA, featuresB, 0.1);
  console.log('  Matches:', matches4.length);
}

test();