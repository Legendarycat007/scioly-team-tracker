// Supabase connection for accounts and shared school data.
// Fill these in from Supabase → Project Settings → API (the "Project URL" and the "anon public" key).
// The anon key is meant to be public: what each person can see is enforced by the database rules in supabase/schema.sql.
// Leave them empty to run the tracker without accounts (data stays in this browser only).
window.TRACKER_CONFIG = {
  supabaseUrl: 'https://pzptngonvoyvvwzcxctc.supabase.co',
  supabaseAnonKey: 'sb_publishable_3fUsm0kzjE8AtDPt_6Fk1A_p5dAeM05',
};
