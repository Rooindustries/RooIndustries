import React from "react";
import UpgradeOrderFlow from "./UpgradeOrderFlow";

export default function UpgradeXoc() {
  return (
    <UpgradeOrderFlow
      heading="Upgrade to Performance Vertex Max"
      intro={
        <>
          This page is only for existing{" "}
          <span className="font-semibold text-accent">Performance Vertex Overhaul</span>{" "}
          customers who want to upgrade to Performance Vertex Max.
        </>
      }
      emailInputId="upgrade-booking-email"
      orderInputId="upgrade-order-id"
      orderHelpId="upgrade-order-id-help"
      errorId="upgrade-order-error"
      inputRingClass="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info-text focus-visible:ring-offset-2 focus-visible:ring-offset-surface-card"
      missingOrderMessage="Please enter the Order ID from your confirmation email. "
      summaryIntro="Here's how your upgrade price is calculated."
      getTargetPackage={(info) => info.xoc}
      getFullPriceLabel={() => "Full Performance Vertex Max price"}
      getFooterTargetLabel={() => "Performance Vertex Max"}
    />
  );
}
