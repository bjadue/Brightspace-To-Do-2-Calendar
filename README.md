# Brightspace-To-Do-2-Calendar
A Chrome Extension that will scrape D2L Brightspace's To-Do list to export assignments to Google Tasks and/or Microsoft To-Do.

### Google Tasks
Connect Google Tasks in the extension, then choose an existing Task List or type a new list name. Export creates the list if no exact title match exists. Within the selected list, an exact assignment-name match (case-insensitive) updates the existing task instead of creating another. If Brightspace has no description, an update preserves the existing task notes. Google Tasks stores due dates without a time.

### Microsoft To Do
Connect Microsoft To Do in the extension, then choose an existing list or type a new list name. Export creates the list if no exact display-name match exists. Within the selected list, an exact assignment-name match (case-insensitive) updates the existing task instead of creating another. If Brightspace has no description, an update preserves the existing task body. The Graph due date includes the assignment end time.

### Automatic export
Enable automatic export in the popup, then select Google Tasks and/or Microsoft To-Do and enter the destination list name for each service. The extension saves these settings locally and exports the assignments scraped from Brightspace whenever its To-Do list loads. Existing matching tasks are updated instead of duplicated. Each selected service must be connected in the popup before automatic export can authenticate.
