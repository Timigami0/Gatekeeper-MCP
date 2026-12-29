// Preloaded by a test: plays the part of a dependency that writes to stdout on its own.
setTimeout(() => {
  console.log('STRAY-CONSOLE-LOG');
  process.stdout.write('STRAY-STDOUT-WRITE\n');
}, 1000);
