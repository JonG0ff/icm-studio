process.on('message', ({ kind, job }) => {
  const report = (outcome) => process.send(outcome, () => process.disconnect());
  if (kind === 'cancel') report({ error: 'execution_aborted' });
  else if (Object.hasOwn(process.env, 'ICM_WORKER_TOKEN')) report({ error: 'token_leaked' });
  else if (job.recipe === 'echo' && job.input?.nested?.check === true) report({ error: 'input_too_large' });
  else if (job.recipe === 'echo') report({ status: 'completed' });
  else if (job.recipe === 'crash') process.exit(9);
  else if (job.recipe === 'quarantine') report({ error: 'container_cleanup_failed' });
});
