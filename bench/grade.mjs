// Grades an answer against required facts.
// facts: [[alt, ...], ...]; each fact passes if any alternative matches.
// An alternative is a case-insensitive regex source.
export function grade(answer, facts) {
  // Drop thousands separators and markdown emphasis so "65,535" and "**100**" match.
  const text = String(answer ?? '').replace(/(\d)[,   ](?=\d{3}\b)/g, '$1').replace(/[*_`]/g, '');
  const hits = facts.map(alts => alts.some(a => new RegExp(a, 'i').test(text)));
  const n = hits.filter(Boolean).length;
  return { hits, score: facts.length ? n / facts.length : NaN, correct: n === facts.length };
}
