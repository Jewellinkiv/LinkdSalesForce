import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { userForRequest } from "@/server/auth";
import { isFinanceOwner } from "@/server/revenue-access";
import { OwnerCompensation } from "@/components/owner-compensation";

export const dynamic = "force-dynamic";
export default async function OwnerPage() {
  const user = await userForRequest(
    new Request("http://internal", { headers: await headers() }),
  );
  if (!user || !isFinanceOwner(user)) notFound();
  return <OwnerCompensation />;
}
