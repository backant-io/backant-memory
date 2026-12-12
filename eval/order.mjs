// Job order for the eval. Arms rotate by unit, so a monotone drift in API
// speed is not spent on one arm and then the next. For two arms this
// alternates which one goes first. For more, each unit starts one arm later.

export function rotate(list, by) {
  const n = list.length;
  if (!n) return [];
  const k = ((by % n) + n) % n;
  return list.slice(k).concat(list.slice(0, k));
}

export function interleavedJobs({ units, arms, reps }) {
  const jobs = [];
  for (let rep = 0; rep < reps; rep++) {
    units.forEach((unit, i) => {
      for (const arm of rotate(arms, i)) jobs.push({ unit, arm, rep });
    });
  }
  return jobs;
}
