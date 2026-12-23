import Image from "next/image";

/** Phone captures are 390×844 rendered at 3× (see scripts/screenshots.config.ts). */
const phones = [
  {
    src: "/screenshots/mobile-dashboard-dark.png",
    title: "Know at a glance",
    desc: "Success rate, overdue schedules and the backups that need you, sized for a phone.",
    alt: "LazyBackup dashboard on a phone in dark mode: Attention badge, last success with an Overdue count, a Needs attention box naming the Redis backup, and a 96% success rate.",
  },
  {
    src: "/screenshots/mobile-history-detail.png",
    title: "Read the real error",
    desc: "A failed run opens on its actual message, here an SSH timeout, with source and destination below.",
    alt: "Failed backup run on a phone in dark mode with the SSH timeout error at the top, the Nginx configs run summary, and its source and destination.",
  },
  {
    src: "/screenshots/mobile-restore-dialog.png",
    title: "Restore safely",
    desc: "Restores default to a fresh copy next to the original; overwriting needs an explicit choice.",
    alt: "Restore dialog on a phone with Restore to a new location selected, the original path shown for in-place restore, and the target host and path.",
  },
  {
    src: "/screenshots/mobile-browse-files.png",
    title: "Pick one file",
    desc: "Browse a folder or volume run, search, download, or restore only the files you selected.",
    alt: "Browse backup files dialog on a phone with a folder open, files selected, and Download and Restore selected buttons.",
  },
] as const;

function Phone({ src, alt, priority = false }: { src: string; alt: string; priority?: boolean }) {
  return (
    <div className="rounded-[2.6rem] bg-slate-800 p-[9px] shadow-2xl shadow-black/60 ring-1 ring-white/10">
      <div className="relative overflow-hidden rounded-[2.1rem] bg-slate-950">
        <span
          className="absolute left-1/2 top-2 z-10 h-[22px] w-[78px] -translate-x-1/2 rounded-full bg-black"
          aria-hidden
        />
        <div className="h-9 bg-slate-950" aria-hidden />
        <div className="relative aspect-[390/844]">
          <Image
            src={src}
            alt={alt}
            fill
            priority={priority}
            sizes="(max-width: 768px) 70vw, 300px"
            className="object-cover object-top"
          />
        </div>
      </div>
    </div>
  );
}

export function MobileShowcase() {
  return (
    <section id="mobile" className="relative overflow-hidden border-t border-white/[0.06] py-24 md:py-32">
      <div
        className="pointer-events-none absolute left-1/2 top-1/3 h-[420px] w-[820px] -translate-x-1/2 rounded-full bg-emerald-500/10 blur-3xl"
        aria-hidden
      />
      <div className="container relative mx-auto px-5 md:px-8">
        <div className="mx-auto max-w-2xl text-center">
          <p className="font-mono text-xs uppercase tracking-[0.2em] text-emerald-400/80">
            On your phone
          </p>
          <h2 className="mt-3 text-3xl font-semibold tracking-tight text-slate-100 md:text-5xl">
            Check last night&rsquo;s backups from bed.
          </h2>
          <p className="mt-4 text-lg leading-relaxed text-slate-400">
            Same app, no separate mobile build. Every page works on a small screen,
            and you can add it to your home screen to open it like an app.
          </p>
        </div>

        <div className="mx-auto mt-14 flex max-w-5xl snap-x lg:max-w-6xl snap-mandatory gap-6 overflow-x-auto px-[15vw] pb-4 md:grid md:snap-none md:grid-cols-2 md:gap-8 md:overflow-visible md:px-0 md:pb-0 lg:grid-cols-4 lg:gap-6">
          {phones.map((phone, i) => (
            <figure
              key={phone.src}
              className={`w-[70vw] max-w-[300px] shrink-0 snap-center md:w-auto md:max-w-none ${
                i % 2 === 1 ? "md:-translate-y-8" : "md:translate-y-4"
              }`}
            >
              <Phone src={phone.src} alt={phone.alt} priority={i === 1} />
              <figcaption className="mt-6 text-center">
                <p className="font-medium text-slate-100">{phone.title}</p>
                <p className="mx-auto mt-1 max-w-[18rem] text-sm leading-relaxed text-slate-400">
                  {phone.desc}
                </p>
              </figcaption>
            </figure>
          ))}
        </div>
      </div>
    </section>
  );
}
