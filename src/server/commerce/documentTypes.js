export const COMMERCE_PARITY_EXCLUDED_DOCUMENT_KEYS = Object.freeze([
  "_rev",
  "_createdAt",
  "_updatedAt",
  "_system",
  "_supabaseRevision",
  "_supabaseCanonicalHash",
  "_supabaseSequence",
  "_supabaseSequences",
  "_commerceCutoverGeneration",
  "_supabaseMirroredAt",
]);

export const REFERRAL_PARITY_CREDENTIAL_KEYS = Object.freeze([
  "creatorPassword",
  "resetToken",
  "resetTokenHash",
  "resetTokenExpiresAt",
  "resetDeliveryToken",
  "registrationVerificationTokenHash",
  "registrationVerificationExpiresAt",
  "registrationVerificationDeliveryToken",
  "passwordResetRequired",
  "credentialVersion",
]);
