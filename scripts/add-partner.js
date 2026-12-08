require('dotenv').config();
const crypto = require('crypto');
const { pool } = require('../src/config/database');
const { hashPassword } = require('../src/services/authService');

/**
 * Give a shop's partner a login to the partner portal (read only).
 *
 *   node scripts/add-partner.js --store "Seaford"
 *   node scripts/add-partner.js --store "Seaford" --user partner_john --name "John Smith" [--password secret]
 *   node scripts/add-partner.js --all-stores           (one partner_<shop> login for every shop)
 *
 * - The default user ID is partner_<shop> (e.g. partner_seaford).
 * - A new login gets a random password, printed once, unless --password is given.
 * - Running it with an existing partner login just links that login to the
 *   shop too (one partner can see several shops); its password is unchanged.
 * - Never touches an existing account that is not a partner.
 * - Partners have the role 'investor' in the database.
 */

function parseArgs(argv) {
  const args = { allStores: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--store') { args.store = value; i++; }
    else if (key === '--user') { args.user = value; i++; }
    else if (key === '--name') { args.name = value; i++; }
    else if (key === '--password') { args.password = value; i++; }
    else if (key === '--all-stores') { args.allStores = true; }
    else if (key === '--dry-run') { args.dryRun = true; }
    else throw new Error(`Unknown option ${key}`);
  }
  if (!args.allStores && !(args.store && args.store.trim())) throw new Error('--store "<shop name>" or --all-stores is required');
  if (args.allStores && (args.user || args.name)) throw new Error('--user and --name only work with a single --store');
  return args;
}

const toSlug = name => name.toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, '');

function randomPassword() {
  const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(10), b => chars[b % chars.length]).join('');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const client = await pool.connect();
  const created = [];
  try {
    const stores = args.allStores
      ? (await client.query('SELECT id, name FROM stores ORDER BY name')).rows
      : (await client.query('SELECT id, name FROM stores WHERE lower(name) = lower($1)', [args.store.trim()])).rows;
    if (!stores.length) throw new Error(`No shop called "${args.store}". Shops: ${(await client.query('SELECT name FROM stores ORDER BY name')).rows.map(r => r.name).join(', ')}`);

    await client.query('BEGIN');
    for (const store of stores) {
      const userId = (args.user || `partner_${toSlug(store.name)}`).trim().toLowerCase();
      const found = await client.query('SELECT id, role FROM users WHERE user_id = $1', [userId]);
      let id;
      if (found.rows[0]) {
        if (found.rows[0].role !== 'investor') throw new Error(`"${userId}" already exists as a ${found.rows[0].role}. Pick another --user.`);
        id = found.rows[0].id;
        console.log(`Using existing partner login ${userId}`);
      } else {
        const name = (args.name || `Partner ${store.name}`).trim().split(/\s+/);
        const password = args.password || randomPassword();
        const r = await client.query(
          `INSERT INTO users (user_id, password_hash, role, first_name, last_name, email)
           VALUES ($1, $2, 'investor', $3, $4, $5) RETURNING id`,
          [userId, await hashPassword(password), name[0], name.slice(1).join(' '), `${userId.replace(/_/g, '.')}@rizins.com`]
        );
        id = r.rows[0].id;
        created.push({ userId, password, store: store.name });
      }
      await client.query(
        'INSERT INTO investor_stores (investor_id, store_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [id, store.id]
      );
      console.log(`  ${userId} can see ${store.name}`);
    }

    if (args.dryRun) { await client.query('ROLLBACK'); console.log('\nDry run: nothing was changed.'); return; }
    await client.query('COMMIT');
    if (created.length) {
      console.log('\nNEW LOGINS (shown once):');
      created.forEach(c => console.log(`  ${c.userId.padEnd(26)} ${c.password}   Partner - ${c.store}`));
    }
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('\n' + e.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

main();
