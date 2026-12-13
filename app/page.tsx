import { Navbar } from "@/components/navbar";
import { StoreFront } from "@/components/store-front";
import { prisma } from "@/lib/prisma";
import ReactMarkdown from "react-markdown";
import { Announcement } from "@/components/announcement";

// 首页改为增量静态渲染：CDN 直接返回，最多 30 秒重新生成一次。
// 原来的 force-dynamic 会让每个访客都现场触发 4 次跨区域数据库查询。
export const revalidate = 30;

export default async function Home() {
  // 4 个查询并行执行，避免串行等待 4 次跨太平洋往返
  const [categoriesData, contactInfo, announcement, articles] = await Promise.all([
    prisma.category
      .findMany({
        orderBy: { priority: "desc" },
        include: {
          products: {
            where: { isActive: true },
            include: {
              _count: {
                select: { licenses: { where: { status: "AVAILABLE" } } },
              },
            },
          },
        },
      })
      .catch((error) => {
        console.warn("Failed to fetch categories (likely during build):", error);
        return [] as any[];
      }),

    prisma.systemSetting
      .findUnique({ where: { key: "site_contact_info" } })
      .catch((error) => {
        console.warn("Failed to fetch contact info:", error);
        return null;
      }),

    prisma.systemSetting
      .findUnique({ where: { key: "site_announcement" } })
      .catch((error) => {
        console.warn("Failed to fetch announcement:", error);
        return null;
      }),

    prisma.article
      .findMany({
        where: { isVisible: true },
        select: { title: true, slug: true },
        orderBy: { createdAt: "desc" },
      })
      .catch((error) => {
        console.warn("Failed to fetch articles:", error);
        return [] as any[];
      }),
  ]);

  const categories = categoriesData.map((cat: any) => ({
    id: cat.id,
    name: cat.name,
    products: cat.products.map((p: any) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      price: p.price.toString(),
      stock: p._count.licenses,
    })),
  }));

  return (
    <main className="min-h-screen bg-background dark text-foreground selection:bg-primary selection:text-primary-foreground flex flex-col">
      <Navbar />

      {/* Dynamic Announcement (Bar + Popup) */}
      <Announcement content={announcement?.value ?? ""} />

      {/* Hero Section - Background Only */}
      <section className="relative overflow-hidden pt-10 pb-6">
        <div className="absolute top-1/2 left-1/2 -z-10 h-[500px] w-[500px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary/20 blur-[100px]" />
      </section>

      {/* Product Section */}
      <section className="container mx-auto max-w-6xl px-4 pb-12 flex-1">
        <StoreFront categories={categories} />
      </section>

      {/* Info Section */}
      <section className="py-12 text-center bg-muted/20">
        <div className="container px-4">
           <p className="mx-auto max-w-xl text-lg text-muted-foreground leading-relaxed">
            GeekFaka 提供安全、极速的虚拟商品交易体验。<br/>
            7x24小时无人值守，支付即刻发货。
          </p>
        </div>
      </section>

      {/* Footer */}
      <footer className="border-t py-12 text-center text-sm text-muted-foreground bg-muted/10">
        <div className="container mx-auto max-w-6xl px-4 space-y-8">
          <div className="space-y-4">
            <p>&copy; {new Date().getFullYear()} GeekFaka. All rights reserved.</p>
            {contactInfo?.value && (
              <div className="prose prose-sm dark:prose-invert mx-auto opacity-80">
                 <ReactMarkdown>{contactInfo.value}</ReactMarkdown>
              </div>
            )}
          </div>
        </div>
      </footer>
    </main>
  );
}
