-- Provider portal (provider.kitani.ai): ZDR applications, signed agreements and identity documents.
-- Apply once as the database owner. Identity documents are AES-256-GCM encrypted by the provider
-- service before they reach the database; the key is a Docker secret and never stored here.

CREATE TABLE IF NOT EXISTS provider_applications (
  id uuid PRIMARY KEY,
  hotkey text NOT NULL CHECK (hotkey ~ '^[1-9A-HJ-NP-Za-km-z]{47,48}$'),
  status text NOT NULL CHECK (status IN ('awaiting_id', 'pending_review', 'approved', 'rejected', 'withdrawn')),
  -- Operator details (Annex A and the parties clause)
  legal_name text NOT NULL CHECK (char_length(legal_name) BETWEEN 1 AND 200),
  entity text NOT NULL CHECK (char_length(entity) <= 200),
  registration_number text NOT NULL CHECK (char_length(registration_number) <= 100),
  address text NOT NULL CHECK (char_length(address) BETWEEN 1 AND 400),
  email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254),
  hosting_provider text NOT NULL CHECK (char_length(hosting_provider) BETWEEN 1 AND 200),
  models text NOT NULL CHECK (char_length(models) BETWEEN 1 AND 400),
  -- Signature (click-to-sign under the US ESIGN Act)
  signer_name text NOT NULL CHECK (char_length(signer_name) BETWEEN 1 AND 200),
  signer_title text NOT NULL CHECK (char_length(signer_title) <= 200),
  agreement_version text NOT NULL,
  agreement_text text NOT NULL,                 -- the exact text signed, with the operator's details filled in
  agreement_sha256 text NOT NULL,
  signed_at timestamptz NOT NULL,
  signed_ip text NOT NULL,
  signed_user_agent text NOT NULL DEFAULT '',
  -- Proof the applicant controls the hotkey: sr25519 signature over hotkey_message
  hotkey_message text NOT NULL,
  hotkey_signature text NOT NULL,
  upload_token_sha256 text,                     -- one-time token for the ID upload step; cleared after use
  id_document_type text CHECK (id_document_type IN ('passport', 'drivers_license', 'national_id')),
  id_submitted_at timestamptz,
  reviewed_at timestamptz,
  reviewed_by text,
  review_note text NOT NULL DEFAULT '' CHECK (char_length(review_note) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS provider_applications_hotkey ON provider_applications (hotkey, created_at DESC);
CREATE INDEX IF NOT EXISTS provider_applications_status ON provider_applications (status, created_at DESC);

CREATE TABLE IF NOT EXISTS provider_documents (
  id uuid PRIMARY KEY,
  application_id uuid NOT NULL REFERENCES provider_applications(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('id_front', 'id_back', 'selfie')),
  mime text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'application/pdf')),
  bytes integer NOT NULL,
  sha256 text NOT NULL,                         -- of the plaintext, for integrity
  iv bytea,
  ciphertext bytea,                             -- NULL once purged
  created_at timestamptz NOT NULL DEFAULT now(),
  purged_at timestamptz,
  UNIQUE (application_id, kind)
);

-- Every admin action, including each time an identity document is opened.
CREATE TABLE IF NOT EXISTS provider_audit (
  id bigserial PRIMARY KEY,
  actor text NOT NULL,
  action text NOT NULL,
  application_id uuid,
  detail text NOT NULL DEFAULT '',
  ip text NOT NULL DEFAULT '',
  at timestamptz NOT NULL DEFAULT now()
);
