export const PLANNER_ROUTE_DESTINATION_LIMIT = 20;

export function plannerRouteMatrixDurations(payload, destinationIds) {
  if (!Array.isArray(payload) || !Array.isArray(destinationIds)) {
    throw new TypeError('Planner route matrix response is invalid.');
  }
  return destinationIds.map((_, index) => {
    const element = payload.find((item) =>
      Number(item?.originIndex ?? 0) === 0 && Number(item?.destinationIndex) === index,
    );
    const seconds = Number.parseFloat(String(element?.duration ?? '').replace(/s$/, ''));
    if (
      element?.condition !== 'ROUTE_EXISTS'
      || element?.status?.code
      || !Number.isFinite(seconds)
      || seconds < 0
    ) return null;
    return Math.max(1, Math.ceil(seconds / 60));
  });
}
