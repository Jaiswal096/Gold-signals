import fs from 'fs';
import path from 'path';

const dist = path.resolve('dist');
if (!fs.existsSync(dist)) {
  fs.mkdirSync(dist, { recursive: true });
}

const files = [
  'index.html',
  'style.css',
  'app.js',
  'README.md',
  'src/utils/timezone.js',
  'src/utils/dynamicRR.mjs',
  'src/utils/pruneOlderSignals.ts',
  'src/utils/pruneOlderSignals.mjs',
  'src/bots/institutional/types.ts',
  'src/bots/institutional/liquiditySweepBot.mjs',
  'src/bots/institutional/auctionProfileBot.mjs',
  'src/bots/institutional/cotPositioningBot.mjs',
  'src/bots/institutional/smtAndOrderFlowBot.mjs',
  'src/bots/institutional/institutionalOrchestrator.mjs',
  'src/bots/core/smcEngine.mjs',
  'src/bots/paperFund/types.ts',
  'src/bots/paperFund/unsupervisedClustering.mjs',
  'src/bots/paperFund/strategyEvolutionEngine.mjs',
  'src/bots/paperFund/learningAdvisor.mjs',
  'src/bots/paperFund/paperExecutionEngine.mjs',
  'src/bots/paperFund/paperStorage.mjs',
  'src/bots/paperFund/paperFundOrchestrator.mjs',
  'src/bots/paperFund/replaySimulator.mjs',
];
for (const file of files) {
  if (fs.existsSync(file)) {
    const dest = path.join(dist, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(file, dest);
    console.log(`Copied ${file} -> dist/${file}`);
  }
}

console.log('Fast static build completed successfully.');
