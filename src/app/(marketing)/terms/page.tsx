import type { Metadata } from "next"

import {
  LegalLink,
  LegalPage,
  LegalSection,
  PROJECT_ISSUES_URL,
} from "@/features/marketing/components/legal-page"

export const metadata: Metadata = {
  title: "Terms of Use",
  description:
    "The ground rules for using Voyagr, a portfolio project: AI itineraries can be wrong, hotel booking runs in test mode, third-party data is provided as is, and there is no warranty.",
}

export default function TermsPage() {
  return (
    <LegalPage
      title="Terms of Use"
      summary="Short and plain. Voyagr is a demonstration project, and using it means accepting that it comes as it is."
      updated="5 December 2026"
    >
      <LegalSection id="what" heading="What Voyagr is">
        <p>
          Voyagr is a portfolio project that shows what an AI travel planner
          can do: you describe a trip, it drafts an itinerary, a budget and
          a packing list, and you can edit them. It is a demonstration
          built by one person, not a commercial service. It may change,
          break or disappear at any time. Voyagr is free: the paid plans on
          the landing page are marked as coming soon, the app has no payment
          system, and nothing is ever charged. Hotel booking currently runs
          in test mode; see{" "}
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
        <p>
          <strong>Test mode.</strong> For now, every booking is made in the
          provider&rsquo;s test (sandbox) environment. The payment form only
          accepts Stripe&rsquo;s published test card numbers, no card is
          charged, no money moves, and a test booking is not a reservation
          you can rely on at a real hotel. Pages in the booking flow say so
          while this is the case, and a test booking stays labelled
          &ldquo;Test booking&rdquo; afterwards.
        </p>
        <ul>
          <li>
            <strong>What applies to a booking.</strong> The price, taxes,
            meal plan and cancellation terms shown when you book. Some hotels
            also charge local fees, payable on arrival. The stay itself is
            subject to the hotel&rsquo;s own rules.
          </li>
          <li>
            <strong>Prices can change until you book.</strong> The app
            re-checks the price with the hotel before booking and asks you to
            accept any change, up or down.
          </li>
          <li>
            <strong>Cancelling.</strong> A confirmed booking can be cancelled
            from its page in the app. Whether anything is refunded depends on
            the cancellation terms shown at booking; a non-refundable rate is
            never free to cancel, and the app cannot override the
            hotel&rsquo;s terms.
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
        <p>
          Before real bookings are switched on, these terms will be updated
          to say who takes payment and how refunds, receipts and payment
          disputes are handled.
        </p>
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
