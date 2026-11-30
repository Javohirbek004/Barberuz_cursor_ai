import { Layout } from "@/components/Layout";
import { Skeleton } from "@/components/ui/skeleton";

const block = "bg-white/8";

/** The public page that opens from a link, before the barber data arrives. */
export function PublicPageSkeleton() {
  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-md mx-auto">
        <div className="relative">
          <Skeleton className={`h-44 w-full rounded-none ${block}`} />
          <Skeleton className="absolute bottom-3 left-4 h-20 w-20 rounded-full border-4 border-background bg-white/10" />
        </div>
        <div className="space-y-3 px-4 pt-4">
          <Skeleton className="h-7 w-40 rounded-lg bg-white/10" />
          <Skeleton className={`h-3 w-full rounded-md ${block}`} />
          <Skeleton className={`h-3 w-2/3 rounded-md ${block}`} />
          <div className="flex gap-2 pt-2">
            <Skeleton className="h-10 flex-1 rounded-2xl bg-primary/15" />
            <Skeleton className={`h-10 flex-1 rounded-2xl ${block}`} />
          </div>
          <Skeleton className={`h-24 w-full rounded-2xl ${block}`} />
          <Skeleton className={`h-24 w-full rounded-2xl ${block}`} />
          <Skeleton className={`h-16 w-full rounded-2xl ${block}`} />
        </div>
      </div>
    </div>
  );
}

/** The barber's home screen, before the account and today's list are ready. */
export function DashboardSkeleton() {
  return (
    <Layout>
      <Skeleton className="mb-2 h-8 w-40 rounded-lg bg-white/10" />
      <Skeleton className={`mb-6 h-4 w-28 rounded-md ${block}`} />
      <div className="mb-8 grid grid-cols-2 gap-3">
        {Array.from({ length: 4 }, (_, index) => (
          <Skeleton key={index} className={`h-28 rounded-2xl ${block}`} />
        ))}
      </div>
      <Skeleton className="mb-3 h-5 w-36 rounded-md bg-white/10" />
      <div className="space-y-2">
        {Array.from({ length: 3 }, (_, index) => (
          <Skeleton key={index} className={`h-16 rounded-2xl ${block}`} />
        ))}
      </div>
    </Layout>
  );
}

/** Form-shaped placeholders for a settings page that is still opening. */
export function FormSkeleton() {
  return (
    <div className="space-y-4 pt-2">
      <Skeleton className="mx-auto h-24 w-24 rounded-2xl bg-white/8" />
      {Array.from({ length: 4 }, (_, index) => (
        <Skeleton key={index} className="h-12 w-full rounded-2xl bg-white/8" />
      ))}
    </div>
  );
}

/** A short list of booking rows, used while a page's list is still loading. */
export function BookingRowsSkeleton({ count = 3 }: { count?: number }) {
  return (
    <div className="space-y-2">
      {Array.from({ length: count }, (_, index) => (
        <Skeleton key={index} className={`h-16 rounded-2xl ${block}`} />
      ))}
    </div>
  );
}
