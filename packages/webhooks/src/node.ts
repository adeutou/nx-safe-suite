/**
 * @nx-safe-suite/webhooks/node
 * For URLs given by customers. Needs Node.js: the Edge runtime cannot choose the address
 * that it connects to.
 *
 * @packageDocumentation
 */

// Only for this file: the rest must run on the Edge runtime.
/// <reference types="node" />

import { lookup } from "node:dns";
import type { LookupAddress } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { isPrivateHost, PRIVATE_ADDRESS } from "./url";

function refusal(hostname: string): Error {
  const error = new Error(`${hostname} leads to a private address.`);
  return Object.assign(error, { code: PRIVATE_ADDRESS });
}

/**
 * The connection uses the addresses checked here. A check made before the request would
 * resolve the name twice, and a hostile DNS server could change its answer in between.
 */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    const [first] = addresses ?? [];
    if (error || !first) callback(error ?? new Error(`${hostname} has no address.`), "", 0);
    else if (addresses.some(({ address }) => isPrivateHost(address))) {
      callback(refusal(hostname), "", 0);
    } else if (options.all) callback(null, addresses);
    else callback(null, first.address, first.family);
  });
};

/**
 * A `fetch` that only connects to public addresses, whatever the DNS answers. It follows
 * no redirection and gives the status and headers of the response, without its body.
 *
 * @example
 * const webhooks = createWebhookSender({ fetch: publicFetch });
 */
export const publicFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  // Node.js does not look up what already is an address.
  if (isPrivateHost(url.hostname)) throw refusal(url.hostname);
  const body = Buffer.from(await request.arrayBuffer());

  return new Promise<Response>((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const outgoing = send(
      url,
      {
        method: request.method,
        headers: { ...Object.fromEntries(request.headers), "content-length": body.byteLength },
        lookup: publicLookup,
        // No shared connection, which could have been opened without these checks.
        agent: false,
        signal: request.signal,
      },
      (incoming) => {
        // The receiver could send a body without end.
        incoming.destroy();
        try {
          const headers = new Headers();
          for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
            headers.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!);
          }
          resolve(new Response(null, { status: incoming.statusCode, headers }));
        } catch (error) {
          // E.g. a status that does not exist.
          reject(new Error("The answer is not valid.", { cause: error }));
        }
      },
    );
    outgoing.on("error", reject);
    outgoing.end(body);
  });
};
