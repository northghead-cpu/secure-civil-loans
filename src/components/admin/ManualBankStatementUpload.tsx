import { useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["application/pdf", "image/jpeg", "image/png"]);

export default function ManualBankStatementUpload({
  userId,
  employeeNumber,
  onUploaded,
}: {
  userId: string;
  employeeNumber: string | null;
  onUploaded: () => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [inputVersion, setInputVersion] = useState(0);

  const upload = async () => {
    if (!file || busy) return;
    if (!ALLOWED_TYPES.has(file.type) || !file.size || file.size > MAX_FILE_BYTES) {
      toast.error("Use a PDF, JPG or PNG bank statement up to 5 MB.");
      return;
    }
    setBusy(true);
    try {
      const { data, error } = await supabase.functions.invoke(
        `upload-kyc-document?kind=bank-statement&target_user_id=${encodeURIComponent(userId)}`,
        file.type === "application/pdf"
          ? (() => { const body = new FormData(); body.set("file", file); body.set("employeeNumber", (employeeNumber ?? "").trim()); return { body }; })()
          : { body: file, headers: { "Content-Type": file.type } },
      );
      if (error || typeof data?.path !== "string") {
        throw new Error("Bank statement upload failed. Check the file and try again.");
      }
      setFile(null);
      setInputVersion((value) => value + 1);
      toast.success("Bank statement attached for review.");
      onUploaded();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Bank statement upload failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-2 rounded border p-3" aria-label="Manual bank statement upload">
      <div>
        <h3 className="font-medium">Bank statement</h3>
        <p className="text-sm text-muted-foreground">
          Upload a statement on the customer’s behalf. It is stored privately and marked pending review.
        </p>
      </div>
      <Label htmlFor={`manual-bank-statement-${userId}`}>Choose statement</Label>
      <Input
        key={inputVersion}
        id={`manual-bank-statement-${userId}`}
        type="file"
        accept=".pdf,.jpg,.jpeg,.png"
        disabled={busy}
        onChange={(event) => setFile(event.target.files?.[0] ?? null)}
      />
      {file && <p className="text-xs text-muted-foreground">{file.name}</p>}
      <Button type="button" disabled={!file || busy} onClick={() => void upload()}>
        {busy ? "Uploading…" : "Upload bank statement"}
      </Button>
    </section>
  );
}
