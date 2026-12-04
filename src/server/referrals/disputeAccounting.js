const lostDodoStatuses = [
  'dispute_lost',
  'dispute_accepted',
  'dispute_expired',
];
const lostPayPalOutcomes = ['RESOLVED_BUYER_FAVOUR', 'ACCEPTED'];

export const isUnresolvedDispute = (dispute) =>
  dispute?.provider === 'paypal'
    ? dispute.status !== 'RESOLVED'
    : ['dispute_opened', 'dispute_challenged'].includes(dispute?.status);

export const isDisputeLost = (dispute) =>
  dispute?.provider === 'paypal'
    ? dispute.status === 'RESOLVED' && lostPayPalOutcomes.includes(dispute.outcome)
    : lostDodoStatuses.includes(dispute?.status);

export function resolveDisputeReferralAccounting(booking, record = {}) {
  const reversed = booking.dodoReferralReversedAfterDispute === true;
  const legacySkipped =
    !Object.hasOwn(booking, 'dodoReferralDisputeAccounted') &&
    booking.dodoReferralReversedAfterDispute === false &&
    booking.dodoDisputeActive === true &&
    (record.dodoDisputes || []).some(isDisputeLost);

  return {
    reversed,
    consumed:
      reversed ||
      booking.dodoReferralDisputeAccounted === true ||
      legacySkipped,
  };
}
