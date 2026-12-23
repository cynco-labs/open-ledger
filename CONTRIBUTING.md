# Contributing

You need Node 22.18 or later.

```bash
npm install
npm run typecheck
npm test
```

Most tests run on an in-memory Postgres. The concurrency tests need a real one: set `TEST_DATABASE_URL` to an empty, throwaway database.

`npm run first-run` does what someone new would: it opens the demo, then packs the package, adds it to an empty app and follows the README to the studio, timing each step and checking every figure. With `TEST_DATABASE_URL` set it goes the whole way. CI runs it on every change.

## What we ask of a change

- A bug fix comes with a test that fails without it.
- Money stays a decimal string outside and a `bigint` inside. Never a `number`.
- A rule that protects the books belongs in Postgres (`src/schema.ts`), with a friendlier check in TypeScript.
- A released migration is never edited. Add a new one.
- A new recipe says in `when` exactly when to record it, and has a test that reaches a report.
- No runtime dependencies.

Open an issue before a large change, so nobody's work is wasted.

## Your contribution's licence

This project is sold to larger businesses as well as given away. By opening a pull request you confirm that the work is yours to give, and you grant Cynco Sdn. Bhd. a permanent, worldwide, royalty-free right to use, change and license it on any terms, including commercially. You keep your copyright.
