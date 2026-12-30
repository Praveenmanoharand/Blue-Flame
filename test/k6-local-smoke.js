// Run only against the synthetic local browser fixture, never a live deployment.
import http from 'k6/http';
import { check, sleep } from 'k6';
const origin = 'http://127.0.0.1:18191';
export const options = {
  stages: [{duration:'10s',target:5},{duration:'20s',target:10},{duration:'10s',target:0}],
  thresholds: { http_req_failed:['rate<0.01'], http_req_duration:['p(95)<1000'], checks:['rate>0.99'] },
  maxRedirects: 0,
};
export default function () {
  const responses = http.batch([`${origin}/api/health`,`${origin}/admin`,`${origin}/pricing`,`${origin}/robots.txt`]);
  for (const response of responses) check(response, {'status 200':r=>r.status===200});
  sleep(1);
}
