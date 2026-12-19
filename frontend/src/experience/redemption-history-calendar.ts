/** Use the same local calendar dates as the existing redemption history display. */
export function moveRedemptionHistoryMonth(month: Date, direction: -1 | 1) {
  return new Date(month.getFullYear(), month.getMonth() + direction, 1);
}
