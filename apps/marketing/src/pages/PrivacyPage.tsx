import { LegalLayout } from '../components/LegalLayout'
import { GITHUB_URL } from '../lib/site'

// ──────────────────────────────────────────────────────────
// PrivacyPage — /privacy
// ──────────────────────────────────────────────────────────
//
// Every claim here is checkable against the published source, which is
// the point: the app is open source, so a vague or flattering
// privacy page is a page someone can disprove in an afternoon. Keep it
// that way. If you change what the app sends, or what the server keeps
// and for how long, change this page in the same PR. The load-bearing
// sources are:
//
//   In apps/desktop/src/renderer:
//   • platform/observability/analytics/posthog.ts, consent.ts,
//     agent-events.ts, github-events.ts — usage data and its switch
//   • features/agent/chat-title.ts, chat-title-backfill.ts — chat names
//   • features/feedback/submit-feedback.ts — the feedback form
//   In apps/desktop/electron:
//   • updater.ts — the GitHub Releases update feeds
//   • secret-store.ts, github-credential-store.ts — keys on the Mac
//   • local-commands/service.ts — what a signed-in Mac registers
//   • provider-usage-readers.ts — usage figures read from a provider
//   packages/protocol/src/scrub.ts — what error reports and logs lose
//   In apps/control-plane/src:
//   • chat-titles.ts, feedback.ts, email.ts — OpenAI, Intercom, Linear, Resend
//   • deletion-lifecycle.ts, cloud/deletion.ts — deleting an account
//   • manage-release-migration.ts — how long a database backup is kept
//   • cloud/store.ts, cloud/lifecycle.ts, cloud/checkpoint.ts,
//     cloud/ready-copies.ts, cloud/proxy.ts — cloud workspaces
//   • remote-hosts/removed.ts, handovers.ts, machines.ts,
//     github-access.ts, pull-request-actions.ts — connected computers
//   • github.ts, cloud/github-connections-store.ts — GitHub
//   • mcp/store.ts, cloud/environment-store.ts — MCP servers, variables
//   apps/relay/README.md — what the relay sees and keeps
//   apps/web/lib/workos-browser.mjs — the WorkOS Hosted AuthKit handoff
// ──────────────────────────────────────────────────────────

export function PrivacyPage() {
  return (
    <LegalLayout title="Privacy" updated="2026-12-26">
      <p>
        Zeros runs coding agents on your Mac, on other computers you connect,
        and in cloud workspaces. This page says what leaves your computer in
        each case, who receives it, and how long it stays.
      </p>
      <p>
        Where it says that we store something encrypted, our server holds the
        key, because it has to use what it stores. Only what your devices and a
        connected computer say to each other is encrypted with keys that we
        don&apos;t have. Where it says that we delete something, backups of our
        database can hold it for up to 14 days longer.
      </p>

      <h2>On your Mac</h2>
      <p>
        The code, chats and terminal output of a workspace on your Mac are
        stored on your Mac. Keys and sign-ins are too: in the agents&apos; own
        files, or encrypted by the app. Your agents talk to their own providers
        directly, under your own account. That traffic doesn&apos;t pass through
        Zeros, and the provider&apos;s privacy policy applies to it.
      </p>
      <p>These things do leave your Mac, each explained below:</p>
      <ul>
        <li>the beginning of a new chat, to give it a name</li>
        <li>
          work that is handed to another computer or to the cloud, and commands
          a cloud agent runs on your Mac
        </li>
        <li>MCP servers you save for more than this computer</li>
        <li>usage data and error reports, unless you turn them off</li>
        <li>what signing in, GitHub, updates and downloads need</li>
        <li>feedback you send us</li>
      </ul>

      <h2>Names for chats</h2>
      <p>
        When you are signed in, our server names your chats on your Mac and in
        the cloud: new ones, and recent ones that have no name yet. The app
        sends it the chat&apos;s first message, or the first 400 and last 100
        characters if it is longer than 500. Our server passes that text to
        OpenAI, asks for it not to be stored, and returns the name. We
        don&apos;t keep the text. For up to 24 hours our server remembers a
        checksum of it and the name, so it doesn&apos;t ask twice. There is no
        switch for this yet. Chats on connected computers are named without our
        server.
      </p>

      <h2>MCP servers</h2>
      <p>
        An MCP server you save only for this computer stays on it. One you save
        for yourself or for an organization is on our server, with its keys and
        sign-ins encrypted, and your Mac and your cloud workspaces get it from
        there. After you remove one, it can be restored for 30 days. Then we
        erase it.
      </p>

      <h2>Cloud workspaces</h2>
      <p>
        A cloud workspace has its own machine, which we rent from Boat. Its
        agents send your prompts and code to their providers from there, under
        your own account. For a cloud workspace we store:
      </p>
      <ul>
        <li>
          <strong>Chats.</strong> The messages, and what the agents did and
          read, are in our database, so you can open them while the machine
          sleeps. They stay until you delete the chat or the workspace. They are
          not end-to-end encrypted: technically, we could read them.
        </li>
        <li>
          <strong>Code.</strong> The repository is on the workspace&apos;s
          machine. When the machine stops, we save one encrypted copy at
          Cloudflare: the Git history, your files, small ignored files such as{' '}
          <code>.env</code>, attachments and the agents&apos; session files, but
          not the files that hold agents&apos; sign-ins. Boat deletes the disk
          of a machine that has been stopped for 14 days; the copy stays until
          you delete the workspace.
        </li>
        <li>
          <strong>Projects.</strong> For a project in use, a stopped machine at
          Boat holds its repositories and what their setup installed, so that
          new workspaces start quickly. If a setup fails, we keep the end of
          what it printed. All of this goes when the project is deleted.
        </li>
        <li>
          <strong>Agent sign-ins.</strong> If you connect Claude, Codex or
          Cursor for cloud workspaces, we store that key or sign-in encrypted
          until you remove it. Claude&apos;s and Cursor&apos;s are given to the
          machine. Codex&apos;s isn&apos;t: its requests go through our server
          to OpenAI, and we don&apos;t store them.
        </li>
        <li>
          <strong>Variables.</strong> Environment variables and environment
          files are stored encrypted and given to the machine. When you change
          or remove one, the old value goes once no workspace uses it any more.
        </li>
        <li>
          <strong>Settings.</strong> What you save for an organization or a
          cloud repository is on our server, also instructions for agents and
          setup commands. Of an API key you create, we keep the name, the first
          characters and a checksum.
        </li>
      </ul>
      <p>
        Files, changes and terminals you open in the app pass through our server
        or go straight to the machine; we don&apos;t store them. Each message
        you send first waits in a queue. That copy is deleted 7 days after the
        message was dealt with. When you delete a cloud workspace, its machine,
        its encrypted copy and its chats are deleted. We keep that it existed,
        with its name, repository, branch and pull request, until your account
        or the organization is deleted.
      </p>

      <h2>Connected computers</h2>
      <p>
        You can connect other computers to your account. For each one we keep
        its name, who may use it and with which rights, its settings, when it
        last answered, and a public key for it and for each connected device. We
        don&apos;t receive its code, file names, chats, terminal output or agent
        sign-ins, unless work is handed over or a cloud agent runs a command
        there. A pull request made there passes through our server to GitHub:
        the repository, the branch and, for a new one, its title and text. We
        don&apos;t keep these.
      </p>
      <p>
        What your devices and a connected computer say to each other is
        encrypted between them. When it goes through our relay, which runs on
        Cloudflare, the relay can&apos;t read it. It sees their network
        addresses, that they are connected, when, and how much they send.
      </p>
      <p>
        Each time an agent there uses GitHub through Zeros, we note which
        computer asked, for whom, for which repository, and the result. We
        delete each note after 30 days.
      </p>
      <p>
        When you remove a computer, everything our server keeps about it goes
        within 30 days. The relay remembers only a random number, so that nobody
        else is given it: for at most 90 days after its last use, and a year
        after that. An organization&apos;s list of changes stays with the
        organization.
      </p>
      <p>
        The Mac you are signed in on is listed on our server too, even if you
        connect no other computer, so that a cloud agent can ask to run a
        command on it. We keep its name, a public key for your approvals, when
        it was reachable, and which cloud workspaces it was connected to. The
        last goes with the workspace, the rest with your account.
      </p>

      <h2>Work that passes through our server</h2>
      <p>
        When an agent hands work to another computer or to a cloud workspace,
        the task and its result pass through our server and are stored
        encrypted. We delete the task once the work has begun, or after 30
        minutes, and the result 24 hours after the work ended. For 30 days we
        keep that it happened.
      </p>
      <p>
        When a cloud agent runs a command on one of your computers, we store the
        command and its output encrypted and delete both after 24 hours. That it
        ran stays with the cloud workspace. What a cloud agent sent or read is
        also part of its chat, and stays there with it.
      </p>

      <h2>GitHub</h2>
      <p>
        Connecting GitHub in Zeros goes through our server. We keep your GitHub
        user name and number, the name on your commits, which accounts our
        GitHub app is installed on and for how many repositories, and when you
        connected or disconnected. Our server also keeps the connection itself,
        encrypted, and gives your Mac, your cloud workspaces and your connected
        computers short-lived access from it. You choose on GitHub which
        repositories it covers.
      </p>
      <p>
        We keep the connection until you disconnect it in Zeros or your account
        is deleted. We then delete it and tell GitHub to end the access we hold.
        Our app stays listed in your GitHub settings until you remove it there.
        If you use the <code>gh</code> sign-in of your Mac or a personal access
        token for workspaces on your Mac, those stay on your Mac. A token you
        enter for cloud workspaces is stored encrypted on our server until you
        remove it; only you can end it at GitHub.
      </p>

      <h2>Sign-in</h2>
      <p>
        Signing in opens a browser handoff through <code>app.zeros.build</code>{' '}
        and WorkOS Hosted AuthKit. WorkOS verifies your email, Google or GitHub
        identity and manages the sign-in credentials. We receive and keep your
        email address, your name and picture when supplied, and which identity
        you used. We also keep a list of your sign-ins with their times and the
        kind of browser. Members of an organization see each other&apos;s name,
        email address and picture. Messages about your account&apos;s security
        or its deletion are sent through Resend.
      </p>

      <h2>Usage data</h2>
      <p>
        The app sends usage data to PostHog in the United States. This is{' '}
        <strong>on by default</strong>. You can turn it off at any time in{' '}
        <strong>Settings → General → Share anonymous usage data</strong>, and
        the app sends none after you do.
      </p>
      <ul>
        <li>
          It says what happened, not what it was about: that a workspace was
          opened, or that an agent&apos;s turn ended, with the agent, model and
          effort, how long it took, its tokens and cost, and how many files were
          attached. It never holds code, prompts, file paths, or names of
          repositories or branches.
        </li>
        <li>
          Each event also carries the version of the app, the system and the
          chip, the size of the screen and the window, the language and the time
          zone.
        </li>
        <li>
          Events have a random number for this Mac, not your name or account.
          The one exception is feedback: that number is attached to it, so we
          can find the related events.
        </li>
        <li>
          Clicks, page text and the screen are not recorded: autocapture and
          session recording are off.
        </li>
        <li>
          The app also asks PostHog which new features are switched on for it.
        </li>
      </ul>

      <h2>Error reports</h2>
      <p>
        Errors in the app are reported to the same PostHog project, and stop
        with the same switch. Before a report is sent, the app removes email
        addresses, your home folder&apos;s name, long folder paths and anything
        that looks like a secret. What is left can still name a file or a
        folder.
      </p>

      <h2>Updates and downloads</h2>
      <p>
        The app looks for a new version on <code>github.com</code>, where its
        releases are published, every few minutes. It also downloads agents and
        their tools from their makers, npm and GitHub, fonts that a design uses
        from Google, and pictures and pages from where they are published. To
        show your usage limits it asks an agent&apos;s provider, with your own
        sign-in.
      </p>

      <h2>Feedback you send us</h2>
      <p>
        Nothing is sent from <strong>Help → Send Feedback</strong> unless you
        submit the form. When you do, we receive your message, the feedback
        type, the area of the app it came from, the app version, your usage data
        number, your account&apos;s name and email address so we can reply, and,
        unless you untick &ldquo;Include logs&rdquo;, the last part of the app
        log. Secrets and email addresses are removed from the log; file paths
        are not. You can read it before sending. We handle feedback in Intercom
        and Linear. Deleting your account doesn&apos;t delete it there; write to
        us and we will.
      </p>

      <h2>Our websites</h2>
      <p>
        zeros.build has no analytics and sets no cookies. It loads its fonts
        from Google. app.zeros.build sets cookies only for signing in; the
        longest lasts 30 days.
      </p>

      <h2>Deleting your account</h2>
      <p>
        You can delete your account yourself at <code>app.zeros.build</code>.
        You then have 30 days to change your mind, but your cloud workspaces and
        personal projects begin to be deleted at once and don&apos;t come back.
        After the 30 days we delete your sign-in at WorkOS, end the GitHub
        connection, and delete your agent sign-ins, variables, MCP servers,
        computers and everything else on this page that belongs to you. An
        organization that only you are in goes with your account.
      </p>
      <p>What stays:</p>
      <ul>
        <li>
          an empty account entry without your name or address, and the record
          that it was deleted
        </li>
        <li>
          what belongs to an organization that others are still in, such as its
          projects, its invitations and its list of changes. You appear there as
          a number, but the email address you were invited with stays
        </li>
        <li>the 30-day and relay entries described above, until they end</li>
        <li>usage data at PostHog, which isn&apos;t linked to your account</li>
        <li>feedback you sent, until you ask us to delete it</li>
      </ul>

      <h2>Who else handles data for us</h2>
      <ul>
        <li>
          <strong>Railway</strong> runs our server and{' '}
          <strong>PlanetScale</strong> its database.
        </li>
        <li>
          <strong>Cloudflare</strong> serves our websites, runs the relay and
          stores the encrypted copies of cloud workspaces.
        </li>
        <li>
          <strong>Boat</strong> runs the machines of cloud workspaces.
        </li>
        <li>
          <strong>WorkOS</strong> handles sign-in and invitations, and{' '}
          <strong>Resend</strong> sends account messages.
        </li>
        <li>
          <strong>OpenAI</strong> writes names for chats.
        </li>
        <li>
          <strong>PostHog</strong> receives usage data and error reports.
        </li>
        <li>
          <strong>Intercom</strong> and <strong>Linear</strong> receive
          feedback.
        </li>
        <li>
          <strong>GitHub</strong> receives what you and your agents do there,
          and publishes our releases.
        </li>
      </ul>
      <p>
        Like every server, these and ours see the network address a request
        comes from. Our database doesn&apos;t hold any.
      </p>

      <h2>Verifying this</h2>
      <p>
        The source is published at{' '}
        <a href={GITHUB_URL} target="_blank" rel="noreferrer">
          github.com/withso/zeros
        </a>
        . If you find a discrepancy between this page and the code, the code is
        the truth and we want to hear about it.
      </p>

      <h2>Contact</h2>
      <p>
        Questions, or a request to delete your data:{' '}
        <a href="mailto:hi@zeros.build">hi@zeros.build</a>.
      </p>
    </LegalLayout>
  )
}
