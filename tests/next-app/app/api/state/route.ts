import { NextResponse } from "next/server";
import { shared } from "@/lib/server";

export const dynamic = "force-dynamic";

/** What the other routes did, for the checks. */
export function GET() {
  const { loads, entries, mails } = shared;
  return NextResponse.json({ loads, entries, mails });
}
