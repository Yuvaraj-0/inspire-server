import 'dotenv/config';

(async () => {
try {
  if (!process.env.FIXTURE_ADMIN_EMAIL || !process.env.FIXTURE_ADMIN_PASSWORD) throw new Error();
  const r1 = await fetch('http://localhost:3001/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: process.env.FIXTURE_ADMIN_EMAIL, password: process.env.FIXTURE_ADMIN_PASSWORD })
  });
  const data = await r1.json();
  if (!data.token) { console.log('Fixture login failed'); process.exit(1); }

  const res = await fetch('http://localhost:3001/categories', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${data.token}` },
    body: JSON.stringify({ name: 'shoes' })
  });
  console.log("Status:", res.status);
} catch { console.error('Check fixture account and local API'); process.exitCode = 1; }
})();
