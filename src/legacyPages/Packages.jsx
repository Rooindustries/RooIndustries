import { useEffect, useState } from "react";
import Footer from "../components/Footer";
import PackagesComp from "../components/Packages";
import packagesFaq from "../lib/packagesFaq";
import {
  fetchHomeSectionData,
  HOME_SECTION_DATA_KEYS,
  readHomeSectionData,
} from "../lib/homeSectionData";
import { reportRequestError } from "../lib/clientRequest";

const { buildPackagesFaqItems } = packagesFaq;

export default function Packages({ initialData = null }) {
  const [packagesList, setPackagesList] = useState(() =>
    Array.isArray(initialData?.packagesList) ? initialData.packagesList : null
  );

  useEffect(() => {
    if (Array.isArray(initialData?.packagesList)) {
      setPackagesList(initialData.packagesList);
      return undefined;
    }

    let active = true;
    const cached = readHomeSectionData(HOME_SECTION_DATA_KEYS.packagesList);
    if (Array.isArray(cached)) {
      setPackagesList(cached);
      return undefined;
    }

    fetchHomeSectionData(HOME_SECTION_DATA_KEYS.packagesList)
      .then((data) => {
        if (active && Array.isArray(data)) setPackagesList(data);
      })
      .catch(reportRequestError);

    return () => {
      active = false;
    };
  }, [initialData?.packagesList]);

  const faqItems = buildPackagesFaqItems(packagesList);

  return (
    <>
      <h1 className="sr-only">PC Game Optimization Packages</h1>
      <PackagesComp
        initialPackages={initialData?.packagesList ?? null}
        initialSectionCopy={initialData?.packagesSettings ?? null}
        initialReviews={
          initialData?.reviews && Array.isArray(initialData.reviews.reviews)
            ? initialData.reviews
            : null
        }
      />
      <section
        id="packages-faq"
        aria-labelledby="packages-faq-heading"
        className="mx-auto w-full max-w-5xl px-5 pb-24 text-ink sm:px-6"
      >
        <div className="grid gap-8 border-t border-line-strong pt-12 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-16">
          <div className="text-center lg:sticky lg:top-32 lg:self-start lg:text-left">
            <h2
              id="packages-faq-heading"
              className="text-balance text-2xl font-bold tracking-tight text-ink sm:text-3xl"
            >
              Package questions
            </h2>
            <p className="mx-auto mt-3 max-w-md text-base leading-7 text-ink-secondary lg:mx-0">
              Pricing, booking, and what each remote session covers.
            </p>
          </div>
          <dl className="divide-y divide-line-soft border-y border-line-soft">
            {faqItems.map((item) => (
              <div key={item.question} className="py-6 sm:py-8">
                <dt className="text-balance text-lg font-semibold leading-snug text-ink">
                  {item.question}
                </dt>
                <dd className="mt-3 text-base leading-7 text-ink-secondary">
                  {item.answer}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </section>
      <Footer />
    </>
  );
}
