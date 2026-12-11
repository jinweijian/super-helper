## MODIFIED Requirements

### Requirement: Presentation is limited to accepted content

Presentation SHALL use the frozen accepted claim and evidence boundaries. The operations path MAY propose source-bound wording of those facts. Runtime SHALL require independent verification of every visible paragraph, complete primary coverage and unchanged scope before rendering the verified wording. Other presentation plans only select and arrange accepted content.

#### Scenario: Model invents a new fact

- **WHEN** presentation output includes text not attributable to accepted claim IDs
- **THEN** that text is discarded and does not reach the user

#### Scenario: Persona changes wording order

- **WHEN** accepted evidence is presented to operations, support, customer, or developer personas
- **THEN** ordering and labels may differ while the factual meaning and outcome remain frozen

#### Scenario: Draft removes a condition or claims unfinished work is complete

- **WHEN** the operations draft omits a material exception or states that a missing artifact has been delivered
- **THEN** runtime withholds the drafted wording and uses the safe fallback
