# San Mateo Love

The community directory and wiki for San Mateo, Costa Rica, live at
[www.sanmateo.love](https://www.sanmateo.love), and **Machu**, the WhatsApp bot
that neighbors use to search and update both.

## What's here

| Path | What it is |
| --- | --- |
| `src/` | Website: React, TypeScript, Vite, Tailwind, shadcn/ui |
| `server/` | Node server: serves the website, the Machu bot, verification, and the group digest |
| `listener/` | Go worker that records messages from WhatsApp groups an administrator enables |
| `supabase/` | Database migrations and the Undo Edge Function |
| `docs/` | [Machu bot](docs/MACHU_BOT.md), [Supabase setup](docs/SUPABASE_SETUP.md), [provider deletion](docs/PROVIDER_DELETION_DEPLOY.md) |

## Run the website locally

You need Node.js 22 and a Supabase project.

```sh
npm ci
cp .env.example .env   # set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY
npm run dev            # http://localhost:8080
```

The bot also needs Twilio and Supabase server credentials; see
[docs/MACHU_BOT.md](docs/MACHU_BOT.md). Set `PUBLIC_BASE_URL` and
`TWILIO_WEBHOOK_URL` if you host your own copy, because they default to
sanmateo.love.

The migrations expect existing `contacts` and `wiki_pages` tables.
`database/wiki_setup.sql` creates `wiki_pages`; a script for the original
`contacts` table is not included yet.

## Test

```sh
npm run test:all
npm run build
(cd listener && go test ./...)
```

## About the WhatsApp listener

`listener/` uses an unofficial WhatsApp client, which breaks WhatsApp's Terms
of Service and can get a number banned. It is optional. Before running it, read
[listener/README.md](listener/README.md) and get the group's agreement.

## Security

Never commit `.env` or any secret, and never give a secret a `VITE_` name:
those values are bundled into the website. Please report vulnerabilities
privately through the repository's Security tab, not in a public issue.

## License

Code is [MIT](LICENSE). The San Mateo Love name, logos, and Machu artwork, and
the directory and wiki content, are not covered by that license.
