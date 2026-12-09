export const metadata = {
  title: "Share your experience",
  description: "Leave us a quick Google review.",
  robots: { index: false, follow: false },
};

export const viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#ffffff",
};

export default function ReviewLayout({ children }) {
  return <div className="font-sans">{children}</div>;
}
