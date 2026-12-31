-- Signing up starts with a link that proves the email address belongs to the person.
ALTER TABLE user_tokens DROP CONSTRAINT user_tokens_purpose_check;
ALTER TABLE user_tokens
  ADD CONSTRAINT user_tokens_purpose_check CHECK (purpose IN ('password_reset', 'invitation', 'signup'));
