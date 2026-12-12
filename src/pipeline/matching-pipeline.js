// Matching Pipeline
// Processes all screenshot pairs and generates match results
// Uses perceptual hashing (pHash/dHash) for robust image matching
// Pure JavaScript implementation - no external dependencies needed

import { computePerceptualHash, hammingDistance, hashSimilarity } from './image-preloader.js';

/**
 * Survey Screenshot Manager
 * Handles loading, matching, and cataloging of survey screenshots
 * using perceptual hashing for fast, robust matching.
 */
export class SurveyScreenshotManager {
  constructor(screenshotPaths, onProgress) {
    this.screenshotPaths = screenshotPaths;
    this.onProgress = onProgress;
    this.hashes = new Map(); // path -> hash hex string
    this.similarityMatrix = new Map(); // pathA,pathB -> similarity
    this.matchResults = new Map(); // pathA,pathB -> match result
    this.matchCount = 0;
    this.totalPairs = 0;
  }

  /** Load all screenshots and compute perceptual hashes */
  async loadScreenshots() {
    console.log(`Computing perceptual hashes for ${this.screenshotPaths.length} screenshots...`);
    
    this.hashes = await computeHashesBatch(this.screenshotPaths, (loaded, total, filename, stage) => {
      this.onProgress?.(loaded, total, filename, stage);
    });
    
    let valid = 0;
    for (const [path, hash] of this.hashes) {
      if (hash && hash !== '0000000000000000') valid++;
    }
    
    console.log(`Computed hashes for ${valid}/${this.screenshotPaths.length} screenshots`);
    return this;
  }

  /** Match all screenshot pairs using perceptual hash similarity */
  async matchAllPairs(minSimilarity = 0.3) {
    const pathArray = Array.from(this.hashes.keys());
    this.totalPairs = (pathArray.length * (pathArray.length - 1)) / 2;
    
    console.log(`Matching ${pathArray.length} screenshots (${this.totalPairs} pairs)...`);
    
    let matchedCount = 0;
    
    // Compute all pairwise similarities
    for (let i = 0; i < pathArray.length; i++) {
      for (let j = i + 1; j < pathArray.length; j++) {
        const pathA = pathArray[i];
        const pathB = pathArray[j];
        
        try {
          const hashA = this.hashes.get(pathA);
          const hashB = this.hashes.get(pathB);
          
          if (!hashA || !hashB) {
            const result = {
              screenshotA: pathA,
              screenshotB: pathB,
              similarity: 0,
              isValid: false,
              matchCount: 0
            };
            const key = `${pathA}|${pathB}`;
            this.matchResults.set(key, result);
            continue;
          }
          
          // Compute similarity
          const similarity = hashSimilarity(hashA, hashB);
          
          // Store in similarity matrix (both directions)
          const keyAB = `${pathA}|${pathB}`;
          const keyBA = `${pathB}|${pathA}`;
          this.similarityMatrix.set(keyAB, similarity);
          this.similarityMatrix.set(keyBA, similarity);
          
          // Determine if match is valid based on threshold
          const isValid = similarity >= minSimilarity;
          
          const result = {
            screenshotA: pathA,
            screenshotB: pathB,
            similarity: similarity,
            isValid,
            matchCount: isValid ? 1 : 0 // perceptual hash gives binary match/no-match
          };
          
          this.matchResults.set(keyAB, result);
          
          if (isValid) {
            matchedCount++;
          }
          
          // Progress logging
          if (matchedCount % 20 === 0 || i * pathArray.length + j >= this.totalPairs - 20) {
            console.log(`Matched ${matchedCount}/${this.totalPairs} valid pairs (pair ${i}.${j}, similarity: ${(similarity * 100).toFixed(1)}%)...`);
          }
          
        } catch (err) {
          console.error(`Error computing similarity ${pathA} vs ${pathB}:`, err);
          const key = `${pathA}|${pathB}`;
          this.matchResults.set(key, {
            screenshotA: pathA,
            screenshotB: pathB,
            similarity: 0,
            isValid: false,
            matchCount: 0,
            error: err.message
          });
        }
      }
    }
    
    this.matchCount = matchedCount;
    console.log(`Matching complete: ${matchedCount}/${this.totalPairs} valid pairs`);
    this.onProgress?.(this.totalPairs, this.totalPairs, 'matching complete');
    
    return this.matchResults;
  }

  /** Get all match results */
  getMatchResults() {
    return this.matchResults;
  }

  /** Get valid matches (above similarity threshold) */
  getValidMatches(minSimilarity = 0.3) {
    return Array.from(this.matchResults.values()).filter(
      r => r.isValid && r.similarity >= minSimilarity
    );
  }

  /** Get summary statistics */
  getSummary() {
    const validMatches = this.getValidMatches();
    return {
      totalScreenshots: this.screenshotPaths.length,
      screenshotsWithHashes: this.hashes.size,
      totalPairs: this.totalPairs,
      matchedPairs: this.matchCount,
      validPairs: validMatches.length,
      matchRate: this.totalPairs > 0 ? this.matchCount / this.totalPairs : 0,
      validMatchRate: this.totalPairs > 0 ? validMatches.length / this.totalPairs : 0,
      averageSimilarity: this.totalPairs > 0 ? 
        Array.from(this.matchResults.values()).reduce((sum, r) => sum + r.similarity, 0) / this.totalPairs : 
        0
    };
  }
}

/** Initialize the survey pipeline from a list of screenshot paths */
export function initSurveyPipeline(screenshotPaths, maxScreenshots, onProgress) {
  const paths = maxScreenshots && screenshotPaths.length > maxScreenshots
    ? screenshotPaths.slice(0, maxScreenshots)
    : screenshotPaths;
  const manager = new SurveyScreenshotManager(paths, onProgress);
  return manager;
}

/** Run full pipeline on screenshot directory paths */
export async function runSurveyPipeline(screenshotPaths, options = {}, onProgress) {
  const {
    minSimilarity = 0.3
  } = options;
  
  const manager = initSurveyPipeline(screenshotPaths, undefined, onProgress);
  
  // Compute hashes
  await manager.loadScreenshots();
  
  // Match all pairs
  await manager.matchAllPairs(minSimilarity);
  
  return {
    summary: manager.getSummary(),
    validMatches: manager.getValidMatches(minSimilarity),
    allMatches: manager.getMatchResults(),
    manager
  };
}

export default { SurveyScreenshotManager, initSurveyPipeline, runSurveyPipeline };
