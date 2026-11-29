---- MODULE ClearRelease ----
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS MaxDl, Fenced, Durable, AllowFail, AllowRestart

MediaSeq == <<"m1", "m2">>
N == Len(MediaSeq)
Media == {MediaSeq[i] : i \in 1..N}
Ids == 1..MaxDl
NoMedia == "none"

VARIABLES dl, nextDl, latest, live, expected, done, failed, inProg, probes,
          verified, cleared, badClear, restarts

ledger == <<live, expected, done, failed, inProg>>
vars == <<dl, nextDl, latest, ledger, probes, verified, cleared, badClear, restarts>>

TrulyComplete(ex, dn, fl, ip) ==
  ex /= {} /\ fl = {} /\ ip = {} /\ \A m \in ex : dn[m] /= 0

Init ==
  /\ dl = [d \in Ids |-> IF d <= N THEN [m |-> MediaSeq[d], st |-> "running"]
                                   ELSE [m |-> NoMedia, st |-> "none"]]
  /\ nextDl = N + 1
  /\ latest = [m \in Media |-> CHOOSE d \in 1..N : MediaSeq[d] = m]
  /\ live = TRUE
  /\ expected = Media
  /\ done = [m \in Media |-> 0]
  /\ failed = {}
  /\ inProg = Media
  /\ probes = {}
  /\ verified = {}
  /\ cleared = FALSE
  /\ badClear = FALSE
  /\ restarts = 0

Redownload(m) ==
  /\ live /\ ~cleared /\ nextDl <= MaxDl
  /\ ~\E d \in Ids : dl[d].m = m /\ dl[d].st = "running"
  /\ dl' = [dl EXCEPT ![nextDl] = [m |-> m, st |-> "running"]]
  /\ latest' = [latest EXCEPT ![m] = nextDl]
  /\ nextDl' = nextDl + 1
  /\ expected' = expected \cup {m}
  /\ inProg' = inProg \cup {m}
  /\ done' = [done EXCEPT ![m] = 0]
  /\ failed' = failed \ {m}
  /\ UNCHANGED <<live, probes, verified, cleared, badClear, restarts>>

ChromeComplete(d) ==
  /\ dl[d].st = "running"
  /\ dl' = [dl EXCEPT ![d].st = "complete"]
  /\ probes' = probes \cup {<<dl[d].m, d>>}
  /\ LET m == dl[d].m IN
     IF live /\ m \in expected /\ m \notin failed /\ done[m] /= d
     THEN /\ done' = [done EXCEPT ![m] = d]
          /\ inProg' = IF Fenced THEN inProg \cup {m} ELSE inProg
          /\ UNCHANGED <<live, expected, failed>>
     ELSE UNCHANGED ledger
  /\ UNCHANGED <<nextDl, latest, verified, cleared, badClear, restarts>>

ChromeInterrupt(d) ==
  /\ AllowFail /\ dl[d].st = "running"
  /\ dl' = [dl EXCEPT ![d].st = "interrupted"]
  /\ LET m == dl[d].m IN
     IF live /\ m \in expected
     THEN LET fl2 == failed \cup {m}
              ip2 == inProg \ {m}
          IN /\ failed' = fl2
             /\ inProg' = ip2
             /\ done' = [done EXCEPT ![m] = 0]
             /\ live' = ~(fl2 /= {} /\ ip2 = {})
             /\ UNCHANGED expected
     ELSE UNCHANGED ledger
  /\ UNCHANGED <<nextDl, latest, probes, verified, cleared, badClear, restarts>>

FileGone(d) ==
  /\ AllowFail /\ dl[d].st = "complete"
  /\ dl' = [dl EXCEPT ![d].st = "gone"]
  /\ UNCHANGED <<nextDl, latest, ledger, probes, verified, cleared, badClear, restarts>>

FireProbe(p) ==
  /\ p \in probes
  /\ probes' = probes \ {p}
  /\ LET m == p[1]
         d == p[2]
         landed == dl[d].st = "complete"
         counts == IF Fenced THEN done[m] = d ELSE done[m] /= 0
         ip2 == IF landed
                THEN (IF counts \/ ~Fenced THEN inProg \ {m} ELSE inProg)
                ELSE (IF counts THEN inProg \ {m} ELSE inProg)
         dn2 == IF ~landed /\ counts THEN [done EXCEPT ![m] = 0] ELSE done
         fl2 == IF ~landed /\ counts THEN failed \cup {m} ELSE failed
         ver2 == IF landed THEN verified \cup {d} ELSE verified
         tc == TrulyComplete(expected, dn2, fl2, ip2)
     IN /\ verified' = ver2
        /\ IF ~live
           THEN UNCHANGED <<ledger, cleared, badClear>>
           ELSE /\ inProg' = ip2
                /\ done' = dn2
                /\ failed' = fl2
                /\ live' = ~(fl2 /= {} /\ ip2 = {})
                /\ cleared' = (cleared \/ tc)
                /\ badClear' = (badClear \/ (tc /\ ~cleared /\
                                \E x \in expected : latest[x] \notin ver2))
                /\ UNCHANGED expected
  /\ UNCHANGED <<dl, nextDl, latest, restarts>>

Restart ==
  /\ AllowRestart /\ restarts = 0
  /\ restarts' = 1
  /\ IF Durable
     THEN UNCHANGED <<ledger, probes>>
     ELSE /\ live' = FALSE
          /\ probes' = {}
          /\ UNCHANGED <<expected, done, failed, inProg>>
  /\ UNCHANGED <<dl, nextDl, latest, verified, cleared, badClear>>

Next ==
  \/ \E m \in Media : Redownload(m)
  \/ \E d \in Ids : ChromeComplete(d) \/ ChromeInterrupt(d) \/ FileGone(d)
  \/ \E p \in probes : FireProbe(p)
  \/ Restart

Fairness ==
  /\ \A d \in Ids : WF_vars(ChromeComplete(d))
  /\ \A p \in Media \X Ids : WF_vars(FireProbe(p))

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
  /\ done \in [Media -> 0..MaxDl]
  /\ expected \subseteq Media /\ failed \subseteq Media /\ inProg \subseteq Media
  /\ probes \subseteq Media \X Ids

SafeRelease ==
  cleared => \A m \in Media : \E d \in verified : dl[d].m = m

LatestVerified == ~badClear

EventuallyReleased == <>cleared
====
