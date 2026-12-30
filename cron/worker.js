// Scheduler: starts GitHub Actions workflows on time via workflow_dispatch.
// GitHub's own cron is best effort and heavily throttled for frequent
// schedules, so a Cloudflare Cron Trigger does the timing instead.
//
// Set up by hand in the Cloudflare dashboard (README, "6. Scheduler"):
//   Cron Trigger  every 10 minutes: */10 * * * *
//   JOBS          text variable, e.g.
//                 [{"repo":"owner/repo","workflow":"capture.yml","ref":"master"}]
//   GH_TOKEN      secret, fine-grained token with only "Actions: read and write"
//                 on the listed repositories
// Every job is started on every trigger.

export default {
  async scheduled(event, env) {
    if (!env.GH_TOKEN) throw new Error('GH_TOKEN secret is not set');
    const jobs = typeof env.JOBS === 'string' ? JSON.parse(env.JOBS) : env.JOBS || [];

    const results = await Promise.allSettled(jobs.map((j) => dispatch(j, env.GH_TOKEN)));
    const failed = [];
    results.forEach((r, i) => {
      const name = `${jobs[i].repo}/${jobs[i].workflow}`;
      if (r.status === 'fulfilled') console.log(`dispatched ${name}`);
      else { console.error(`FAILED ${name}: ${r.reason.message}`); failed.push(name); }
    });
    // A thrown error marks the invocation as failed in the Worker logs.
    if (failed.length) throw new Error(`dispatch failed: ${failed.join(', ')}`);
  },
};

async function dispatch(job, token) {
  const url = `https://api.github.com/repos/${job.repo}/actions/workflows/${job.workflow}/dispatches`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'timelens-cron',
    },
    body: JSON.stringify({ ref: job.ref }),
  });
  if (res.status !== 204) {
    throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  }
}
