export function idf(documentFrequency, documentCount) {
  if (documentFrequency <= 0 || documentCount <= 0) return 0;
  return Math.log(1 + (documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5));
}

export function normalizedTermWeight(tf, fieldLength, averageLength, boost, k1, b) {
  if (tf <= 0) return 0;
  const safeAverage = averageLength > 0 ? averageLength : 1;
  const lengthRatio = fieldLength / safeAverage;
  return (boost * tf) / (1 - b + b * lengthRatio);
}

export function bm25FromWeight(weight, k1) {
  if (weight <= 0) return 0;
  return (weight * (k1 + 1)) / (weight + k1);
}

export function freshnessBoost(publishedAt, now = Date.now()) {
  if (!publishedAt) return 0;
  const timestamp = Date.parse(publishedAt);
  if (!Number.isFinite(timestamp)) return 0;
  const ageDays = Math.max(0, (now - timestamp) / 86_400_000);
  return 0.06 * Math.exp(-ageDays / 1460);
}

export function domainAuthority(pageCount, averageQuality) {
  const breadth = Math.min(0.18, Math.log1p(pageCount) * 0.035);
  return breadth + Math.max(0, Math.min(1, averageQuality)) * 0.22;
}

export function computeQuality({ httpStatus, title, description, content }) {
  let quality = httpStatus >= 200 && httpStatus < 300 ? 0.55 : 0.25;
  if (title) quality += 0.12;
  if (description) quality += 0.08;
  const length = content ? content.length : 0;
  if (length >= 500) quality += 0.1;
  if (length >= 2000) quality += 0.08;
  if (length >= 8000) quality += 0.07;
  return Math.max(0, Math.min(1, quality));
}

export function roundScore(value) {
  return Math.round(value * 10_000) / 10_000;
}
