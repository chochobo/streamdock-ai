// Stand-in for image-worker.mjs: answers with its input, except "stuck" (never) and "slow" (200 ms).
if (process.env.STICKY_WORKER_EXIT) process.exit(1);
process.on('message', ({ id, input }) => {
  if (input === 'stuck') return;
  const value = Buffer.isBuffer(input) || ArrayBuffer.isView(input) ? 'warm' : input;
  setTimeout(() => process.send({ id, value }), input === 'slow' ? 200 : 0);
});
process.on('disconnect', () => process.exit(0));
