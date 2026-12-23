import 'dotenv/config';
const token = process.env.FIXTURE_ADMIN_TOKEN;
if (!token) throw new Error('Supply a fixture admin token for this local diagnostic');

async function run() {
  const res = await fetch('http://localhost:3001/categories', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({ name: 'test-category' })
  });
  console.log('Status:', res.status);
}
run();
