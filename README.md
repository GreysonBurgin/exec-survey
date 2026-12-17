# Chapter exec survey

A short survey for fraternity and sorority exec officers, with a private results page.

- `public/index.html` is the survey. Each screen saves as it is answered.
- `public/results.html` is the results page, opened at `/results#<RESULTS_KEY>`.
- `server.js` serves both and stores answers in Postgres.

## Run

```
npm install
DATABASE_URL=postgres://... RESULTS_KEY=<long random string> npm start
```

Without `DATABASE_URL` the server keeps answers in memory, which is only for trying it locally.

## Data

- `responses`: one row per person, answers stored as JSON, with whether they finished.
- `contacts`: follow-up emails, deliberately not linked to any response.
