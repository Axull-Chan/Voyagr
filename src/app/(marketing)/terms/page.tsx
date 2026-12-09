import type { Metadata } from "next"

import { bookingConfig } from "@/lib/config/providers"

import {
  LegalLink,
  LegalPage,
  LegalSection,
  PROJECT_ISSUES_URL,
} from "@/features/marketing/components/legal-page"

export const metadata: Metadata = {
  title: "Terms of Use",
  description:
    "The ground rules for using Voyagr, a portfolio project: AI itineraries can be wrong, hotel bookings are paid to and processed by Nuitée Connect, third-party data is provided as is, and there is no warranty.",
}

export default function TermsPage() {
  // Read at build time (the page is static, and booking settings only change
  // with a redeploy), so the test-mode notice disappears with the switch to live.
  const booking = bookingConfig()
  const testMode = booking.enabled && booking.mode === "sandbox"

  return (
    <LegalPage
      title="Terms of Use"
      summary="Short and plain. Voyagr is a demonstration project, and using it means accepting that it comes as it is."
      updated="9 December 2026"
    >
      <LegalSection id="what" heading="What Voyagr is">
        <p>
          Voyagr is a portfolio project that shows what an AI travel planner
          can do: you describe a trip, it drafts an itinerary, a budget and
          a packing list, and you can edit them. It is a demonstration
          built by one person, not a commercial service. It may change,
          break or disappear at any time. Voyagr itself is free: the paid
          plans on the landing page are marked as coming soon and Voyagr
          never charges you. The one thing you can pay for through the app
          is a hotel booking, and that payment goes to the booking provider,
          not to Voyagr; see{" "}
          <LegalLink href="#bookings">Hotel bookings</LegalLink> below.
        </p>
      </LegalSection>

      <LegalSection id="check" heading="Check everything before you travel">
        <p>
          Itineraries and chat suggestions are written by an AI model and can
          be wrong. Opening hours, prices, travel times and distances are
          estimates. A place can have closed, moved or never been what the
          description says. Weather is a forecast or a typical-weather
          figure, not a promise, and any hotel marked as an example is a
          placeholder for budgeting, not a real listing.
        </p>
        <p>
          Before you book or travel, confirm every detail that matters
          (visas, entry rules, health requirements, safety advice, bookings,
          opening times and costs) with official or first-hand sources. You
          are responsible for your own travel decisions.
        </p>
      </LegalSection>

      <LegalSection id="bookings" heading="Hotel bookings">
        <p>
          You can search for hotel rooms near a trip and book one from the
          trip&rsquo;s &ldquo;Where you&rsquo;re staying&rdquo; panel. Rooms,
          prices and bookings come from LiteAPI (Nuit&eacute;e Connect), a
          hotel-booking provider. Voyagr is not a hotel or a travel agent: it
          does not own or run any property, and it does not set prices,
          availability or cancellation terms.
        </p>
        {testMode ? (
          <p>
            <strong>Test mode right now.</strong> Bookings are currently made
            in the provider&rsquo;s test (sandbox) environment: the payment
            form only accepts Stripe&rsquo;s published test card numbers, no
            card is charged, and a test booking is not a reservation at a real
            hotel. It stays labelled &ldquo;Test booking&rdquo;. The payment
            terms below apply once real bookings are switched on.
          </p>
        ) : null}
        <ul>
          <li>
            <strong>What applies to a booking.</strong> The price, taxes,
            meal plan and cancellation terms shown when you book. Some hotels
            also charge local fees, payable on arrival. The stay itself is
            subject to the hotel&rsquo;s own rules.
          </li>
          <li>
            <strong>Who takes your payment.</strong> Nuit&eacute;e Connect
            (LiteAPI) is the merchant of record for the card payment. You pay
            them directly, through a payment form provided by their payment
            processor, Stripe, and the charge appears on your card statement
            under Nuit&eacute;e Connect&rsquo;s statement descriptor, which
            may not mention Voyagr. Your card details go straight to Stripe:
            Voyagr never sees or stores your card number.
          </li>
          <li>
            <strong>The price you pay.</strong> The total shown at checkout,
            after the final price check, is the amount charged, in the
            currency shown. If that isn&rsquo;t your card&rsquo;s currency,
            your card issuer may convert it at its own rate and add its own
            foreign-transaction or card fees; those are between you and your
            issuer.
          </li>
          <li>
            <strong>Prices can change until you book.</strong> The app
            re-checks the price with the hotel before booking and asks you to
            accept any change, up or down.
          </li>
          <li>
            <strong>Cancelling and refunds.</strong> A confirmed booking can
            be cancelled from its page in the app. Whether anything is
            refunded depends on the hotel&rsquo;s cancellation terms shown at
            booking; a non-refundable rate is never free to cancel, and the
            app cannot override those terms. A refund is paid by
            Nuit&eacute;e Connect back to the card you paid with; how long it
            takes to show on your statement depends on your card issuer.
          </li>
          <li>
            <strong>Payments that don&rsquo;t become a booking.</strong> Your
            card may be authorised (a hold placed) before the booking itself
            is completed. If the booking is then not completed, the hold is
            not taken as a payment: it is released automatically when the
            authorisation expires, under Nuit&eacute;e Connect&rsquo;s and
            Stripe&rsquo;s rules. When it disappears from your statement
            depends on your card issuer.
          </li>
          <li>
            <strong>Receipts.</strong> For a confirmed booking, the
            provider&rsquo;s invoice can be downloaded as a PDF from the
            booking&rsquo;s page in the app. The trip&rsquo;s PDF export lists
            the booking with its confirmation code and exact price and points
            to that page for the receipt.
          </li>
          <li>
            <strong>Disputes and chargebacks.</strong> If something about a
            charge is wrong, contact us first (see{" "}
            <LegalLink href="#changes">Changes and contact</LegalLink>) or
            Nuit&eacute;e Connect&rsquo;s booking support, quoting the
            booking&rsquo;s confirmation code; many problems can be fixed by a
            cancellation or refund. You can also dispute the charge with your
            card issuer. Because Nuit&eacute;e Connect is the merchant of
            record, a dispute or chargeback is handled between your issuer and
            Nuit&eacute;e Connect, not by Voyagr.
          </li>
          <li>
            <strong>Unconfirmed bookings.</strong> Occasionally the app
            can&rsquo;t tell straight away whether a booking went through. It
            then shows the booking as being confirmed and keeps checking with
            the provider. Don&rsquo;t book the same stay elsewhere meanwhile;
            if it stays unconfirmed for several days, contact the hotel.
          </li>
          <li>
            <strong>Guest details.</strong> Enter the lead guest&rsquo;s
            real name and email; the hotel needs them. If the lead guest
            isn&rsquo;t you, make sure they agree to you sharing their
            details for the booking.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="third-party" heading="Third-party data">
        <p>
          Places, weather, exchange rates, maps and photos come from outside
          providers such as OpenTripMap, OpenStreetMap, Open-Meteo,
          Frankfurter, OpenFreeMap and Unsplash. That data is provided as
          is. It can be incomplete, out of date or wrong, and those
          providers set their own terms for their data. Photos belong to
          their photographers and are shown with credit.
        </p>
      </LegalSection>

      <LegalSection id="account" heading="Your account and your content">
        <ul>
          <li>
            Keep your password to yourself and give accurate details when you
            sign up. You are responsible for what happens under your account.
          </li>
          <li>
            What you put in is yours. By using the app you let it store and
            process that content, including sending the relevant parts to the
            services described in the{" "}
            <LegalLink href="/privacy">Privacy Policy</LegalLink>, in order to
            run the features you asked for.
          </li>
          <li>
            Do not put anything sensitive or confidential in trip notes or
            chat, and do not enter other people&rsquo;s personal details,
            except a booking&rsquo;s lead guest with their agreement (see
            above).
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="use" heading="Fair use">
        <p>Please do not:</p>
        <ul>
          <li>break the law, or use the app to harm or harass anyone;</li>
          <li>
            try to get around the daily limits on trip generation and chat,
            probe the site for weaknesses, or overload it with automated
            requests;
          </li>
          <li>
            use the app to make the AI produce abusive, illegal or deceptive
            content, or to attack the services it relies on.
          </li>
        </ul>
        <p>
          The limits exist because the AI quota is shared and free. They can
          change, and an account that abuses the app may be limited or
          removed.
        </p>
      </LegalSection>

      <LegalSection id="warranty" heading="No warranty, limited liability">
        <p>
          Voyagr is provided &ldquo;as is&rdquo; and &ldquo;as
          available&rdquo;, without warranties of any kind, whether express
          or implied, including that it is accurate, reliable, uninterrupted
          or fit for any particular purpose. To the fullest extent the law
          allows, the owner is not liable for any loss or damage arising from
          using the app or relying on what it produces, including missed
          bookings, wasted trips, extra costs or lost data. That includes
          anything a hotel or the booking provider does or fails to do. Nothing here
          limits any right you have that cannot lawfully be limited.
        </p>
        <p>
          Data can be lost. Keep your own copy of anything important; you can
          download a trip as a file from the trip menu.
        </p>
      </LegalSection>

      <LegalSection id="ending" heading="Ending things">
        <p>
          You can stop using Voyagr whenever you like and delete your trips
          from within the app. To have your whole account removed, see the
          deletion section of the{" "}
          <LegalLink href="/privacy#deleting">Privacy Policy</LegalLink>. The
          owner may change or shut down the app, or remove accounts, at any
          time, and will try to give notice where that is practical, but is
          not obliged to.
        </p>
      </LegalSection>

      <LegalSection id="changes" heading="Changes and contact">
        <p>
          These terms may be updated; the date at the top shows the latest
          version, and continuing to use the app after a change means you
          accept it. Questions go to the project&rsquo;s{" "}
          <LegalLink href={PROJECT_ISSUES_URL}>GitHub issues</LegalLink>{" "}
          (public, so keep private details out of them).
        </p>
        <p>
          These terms are a plain-language description for a hobby project,
          not legal advice, and make no claim to satisfy any particular
          jurisdiction&rsquo;s requirements.
        </p>
      </LegalSection>
    </LegalPage>
  )
}
