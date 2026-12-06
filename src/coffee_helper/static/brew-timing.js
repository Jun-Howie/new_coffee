// A source timestamp belongs to camera start, not to recognition completion.
export function completionTiming({selectionAt, startAt, now, source, firstPourSourceTime}) {
  const seconds = (now - selectionAt) / 1000;
  const result = {seconds, source};
  if (source !== 'camera' || !Number.isFinite(firstPourSourceTime) || firstPourSourceTime < 0
      || !Number.isFinite(startAt) || startAt < selectionAt) return result;
  const preparation = (startAt - selectionAt) / 1000 + firstPourSourceTime;
  if (preparation > seconds) return result;
  return {...result, preparation_seconds: preparation, brewing_seconds: seconds - preparation};
}
