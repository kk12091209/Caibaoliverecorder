import { networkInterfaces } from 'node:os';

// This is a local hint for scheduling retries. A usable LAN or VPN address
// permits an upload attempt even if the last DNS lookup or request failed.
export function publicationNetworkOnline(readInterfaces = networkInterfaces) {
  try {
    return Object.values(readInterfaces()).some(addresses => addresses?.some(({internal, address}) =>
      !internal && address && address !== '0.0.0.0' && address !== '::' &&
      !/^169\.254\.|^fe[89ab][0-9a-f]:/i.test(address)
    ));
  } catch {
    // If the OS cannot enumerate interfaces, let the ordinary retry run.
    return true;
  }
}
