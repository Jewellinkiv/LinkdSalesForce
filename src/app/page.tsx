import Workspace from "@/components/workspace";
export const dynamic = "force-dynamic";
export default function Page() {
  return (
    <Workspace
      accountPerformanceEnabled={
        process.env.ACCOUNT_PERFORMANCE_LOCATION !== "command-centre"
      }
    />
  );
}
