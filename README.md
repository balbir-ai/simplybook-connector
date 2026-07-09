# MH Consultation Booking

A lightweight Node.js/Express backend for handling appointment booking flows with SimplyBook.me and Mollie payments. It exposes a set of REST endpoints that your frontend can call to fetch services, performers, availability, intake forms, and submit bookings.

## Overview

This project is designed to sit between your frontend and SimplyBook.me. It provides:

- Booking submission with payment initiation
- Service and location lookup
- Performer and availability queries
- Intake form field lookup
- Promo code validation
- Mollie webhook handling for booking confirmation

## Project Structure

- [api/index.js](api/index.js) — Express app entry point
- [api/simplybook-rpc.router.js](api/simplybook-rpc.router.js) — booking and SimplyBook API routes
- [package.json](package.json) — scripts and dependencies
- [vercel.json](vercel.json) — Vercel deployment config

## Requirements

- Node.js 24.x
- npm
- Access to SimplyBook.me API credentials
- A Mollie API key for payment processing

## Quick Start

1. Install dependencies

```bash
npm install
```

2. Create a local environment file

Create a file named `.env` in the project root with the following variables:

```env
PORT=3000
SIMPLYBOOK_COMPANY_LOGIN=your_company_login
SIMPLYBOOK_API_KEY=your_api_key
SIMPLYBOOK_API_SECRET=your_api_secret
MOLLIE_API_KEY=your_mollie_api_key
```

3. Start the server locally

```bash
npm start
```

The app will run at:

```text
http://localhost:3000
```

You can test the health endpoint at:

```text
http://localhost:3000/
```

## API Endpoints

### Booking and Payment

- `POST /api/book` — Submit a booking and create a Mollie payment

### Service Discovery

- `GET /api/services` — Retrieve services and merged location data
- `GET /api/performers` — Retrieve performers for a service
- `GET /api/first-working-day` — Get the first available working day
- `GET /api/calendar` — Retrieve a work calendar for a unit
- `GET /api/slots` — Get available time slots
- `GET /api/intake-forms` — Get intake form fields for a service
- `GET /api/validate-promo` — Validate a promo code

### Webhook

- `POST /api/webhook/mollie` — Mollie webhook endpoint for payment confirmation

## Example Requests

### Health check

```bash
curl http://localhost:3000/
```

### Fetch services

```bash
curl http://localhost:3000/api/services
```

### Create a booking

```bash
curl -X POST http://localhost:3000/api/book \
  -H "Content-Type: application/json" \
  -d '{
    "eventId": "1",
    "unitId": "2",
    "date": "2026-07-10",
    "time": "10:00",
    "serviceTitle": "Consultation",
    "servicePrice": "49.00",
    "clientData": {
      "name": "Jane Doe",
      "email": "jane@example.com"
    },
    "additionalFields": {}
  }'
```

## Deployment on Vercel

This project is already configured for Vercel via [vercel.json](vercel.json).

1. Push the project to GitHub
2. Import it into Vercel
3. Add the same environment variables in the Vercel dashboard
4. Deploy

> Make sure your production URL is reachable by Mollie and that webhook URLs are configured correctly.

## Notes

- The booking flow currently uses a hardcoded production base URL for webhook generation and redirect handling. If you change environments, update the relevant values in [api/simplybook-rpc.router.js](api/simplybook-rpc.router.js).
- The webhook logic is designed to be idempotent and avoid duplicate booking confirmations.
- Keep your SimplyBook and Mollie credentials private and never commit them to source control.

## Troubleshooting

- If the server fails to start, confirm that all required environment variables are present.
- If bookings fail, verify your SimplyBook credentials and that the selected event/unit/date/time are valid.
- If Mollie payments do not complete, check your webhook URL and payment configuration in the Mollie dashboard.

## Note
You need to call the actual simplebook production API for deployment
