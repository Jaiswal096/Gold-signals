/**
 * Netlify Function v2: GET /api/geo
 * Reads Netlify's native IP geolocation (`context.geo` / `x-nf-geo` fallback)
 * with mandatory no-store headers so CDN never caches visitor IP timezone.
 */

export default async (req, context) => {
  if (req.method === 'OPTIONS') {
    return new Response('', {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'CDN-Cache-Control': 'no-store',
      },
    });
  }

  let headerGeo = null;
  try {
    const rawHeader = req.headers?.get('x-nf-geo');
    if (rawHeader) {
      headerGeo = JSON.parse(Buffer.from(rawHeader, 'base64').toString('utf8'));
    }
  } catch (_) {}

  const geo = (context?.geo && (context.geo.timezone || context.geo.city || context.geo.country))
    ? context.geo
    : (headerGeo || {});

  const timezone = geo.timezone ?? null;
  const payload = {
    timezone,
    city: geo.city ?? null,
    countryCode: geo.country?.code ?? null,
    countryName: geo.country?.name ?? null,
    source: timezone ? 'netlify-ip-geo' : 'unavailable',
  };

  return Response.json(payload, {
    status: 200,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'CDN-Cache-Control': 'no-store',
      'Netlify-CDN-Cache-Control': 'no-store',
    },
  });
};

export const config = {
  path: '/api/geo',
};
