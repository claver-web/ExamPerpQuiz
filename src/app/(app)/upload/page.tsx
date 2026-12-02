import { scoped } from "@/lib/user";
import { UploadForm } from "@/components/upload-form";
import { DocList } from "@/components/doc-list";
import { PageHeader } from "@/components/ui";
import { hasApiKey } from "@/lib/ai";
import { getDB } from "@/lib/db";
import { pendingJobs } from "@/lib/upload-jobs";

export const dynamic = "force-dynamic";
export const metadata = { title: "Upload PDF" };

async function UploadPage() {
  const docs = [...getDB().documents].reverse();
  const pending = await pendingJobs();
  return (
    <>
      <PageHeader
        title="Add a PDF"
        subtitle="Choose a PDF of MCQs. We pick out each question, find the answer and sort it by subject and topic."
      />
      <UploadForm hasKey={hasApiKey()} pending={pending} />
      {docs.length > 0 && (
        <div className="mt-8">
          <h2 className="mb-2 text-xl font-bold">Your PDFs</h2>
          <DocList docs={docs} />
        </div>
      )}
    </>
  );
}

export default scoped(UploadPage);
