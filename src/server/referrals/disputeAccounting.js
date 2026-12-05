const lostDodoStatuses = ['dispute_lost', 'dispute_accepted', 'dispute_expired'];
const wonDodoStatuses = ['dispute_won', 'dispute_cancelled'];
const lostPayPalOutcomes = ['RESOLVED_BUYER_FAVOUR', 'ACCEPTED'];
const wonPayPalOutcomes = ['RESOLVED_SELLER_FAVOUR', 'RESOLVED_WITH_PAYOUT', 'CANCELED_BY_BUYER', 'DENIED'];

const disputeEnding = (dispute) => {
  if (dispute?.provider !== 'paypal') {
    return lostDodoStatuses.includes(dispute?.status) ? 'lost'
      : wonDodoStatuses.includes(dispute?.status) ? 'won' : '';
  }
  if (dispute.status !== 'RESOLVED') return '';
  return lostPayPalOutcomes.includes(dispute.outcome) ? 'lost'
    : wonPayPalOutcomes.includes(dispute.outcome) ? 'won' : '';
};

export const isUnresolvedDispute = (dispute) => disputeEnding(dispute) === '';

export const isDisputeLost = (dispute) => disputeEnding(dispute) === 'lost';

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
