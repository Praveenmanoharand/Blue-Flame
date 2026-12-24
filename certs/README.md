# Supabase PostgreSQL TLS CA
Download the official, public Supabase CA from the vendor documentation:
https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt
Save as certs/supabase-ca.crt. The app uses this CA only for its Supabase database host and continues enforcing sslmode=verify-full (hostname and CA verification). Vercel includes the file with the function. Never place a private key, password, or database URL here. Review certificate rotation against the official documentation.
https://supabase.com/docs/guides/platform/ssl-enforcement
