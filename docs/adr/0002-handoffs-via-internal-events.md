# Runs hand off through internal events, not tracker labels

The reference factory chains Runs by writing GitHub labels. Here, a Run's end publishes an internal event that serves as the next Trigger (a Handoff). Label writes spend GitHub's scarce content-creation budget (80/min, 500/h) and add a polling delay to every hop. The tracker is reserved for human intent, plus batched status write-backs for humans to read.
